import { execFile } from 'node:child_process';
import { writeSync } from 'node:fs';

const NAMESPACE = 'upgrade-agent';
const PLAN = 'upgrade-order-plan';
const KUBECTL_TIMEOUT_MS = 20_000;
const MAX_PLAN_BYTES = 128_000;
const DROPPED = 'dropped: size';

function kubectl(args, signal, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('kubectl', ['-n', NAMESPACE, ...args], {
      timeout: KUBECTL_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout) => {
      signal.removeEventListener('abort', stop);
      if (error) {
        const why = error.killed ? `timed out after ${KUBECTL_TIMEOUT_MS}ms` : `kubectl exit ${error.code ?? error.signal}`;
        reject(new Error(why));
      } else {
        resolve(stdout);
      }
    });
    // execFile uses killSignal for its own timeout, but its abort option sends SIGTERM.
    const stop = () => child.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    // kubectl can exit before it reads the manifest. execFile reports that failure.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function readConfigMap(name, signal, optional = false) {
  try {
    const args = ['get', 'cm', name, '-o', 'json'];
    if (optional) args.push('--ignore-not-found');
    const text = await kubectl(args, signal);
    if (optional && !text.trim()) return null;
    const cm = JSON.parse(text);
    if (cm?.kind !== 'ConfigMap' || cm.metadata?.name !== name || cm.metadata?.namespace !== NAMESPACE) {
      throw new Error('unexpected ConfigMap');
    }
    return cm;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${name} unreadable: invalid JSON`);
    throw new Error(`${name} unreadable: ${error.message}`);
  }
}

function readRecords(state) {
  try {
    const records = JSON.parse(state.data?.records);
    if (Array.isArray(records) && records.every(row => Number.isSafeInteger(row?.pr) && row.pr > 0)) return records;
  } catch {
    // The lane has no usable snapshot yet.
  }
  throw new Error('upgrade-lane-state data.records missing or unreadable');
}

function readPrevious(cm) {
  if (!cm) return null;
  try {
    const plan = JSON.parse(cm.data?.plan);
    if (plan?.error === DROPPED) return null;
    const rows = [plan?.entries, plan?.retained === undefined ? [] : plan.retained];
    const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
    if (typeof plan?.table === 'string' && rows.every(list => Array.isArray(list) && list.every(row =>
      Number.isSafeInteger(row?.pr) && row.pr > 0 && (row.head === null || /^[0-9a-f]{40}$/.test(row.head))
      && Number.isInteger(row.attempts) && row.attempts >= 0 && validTime(row.first_seen) && validTime(row.expires_at)
      && (row.planned_at === null || validTime(row.planned_at))))) {
      return plan;
    }
  } catch {
    // A failed read must preserve the last saved history.
  }
  throw new Error(`${PLAN} data.plan missing or unreadable`);
}

function log(message) {
  try {
    writeSync(2, `upgrade-order-plan: ${message}\n`);
  } catch {
    // A closed stderr must not turn the result into a Failed pod.
  }
}

export async function publishOrderPlan({ now = Date.now(), deadlineMs = 100_000 } = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = performance.now() + deadlineMs;
  // Exit 0 on every publisher outcome because the health gate counts Failed pods
  // in upgrade-agent as potential regressions.
  const expire = () => {
    controller.abort();
    log(`process deadline reached after ${deadlineMs}ms`);
    process.exit(0);
  };
  const timer = setTimeout(expire, deadlineMs);

  try {
    const state = await readConfigMap('upgrade-lane-state', signal);
    const records = readRecords(state);
    const orders = await readConfigMap('upgrade-work-orders', signal).then(cm => cm.data ?? {}, () => null);
    const previous = readPrevious(await readConfigMap(PLAN, signal, true));
    const { planOrders } = await import('./lane-orders.mjs');
    const plan = planOrders(records, orders, previous, now);
    const count = `${plan.entries.length} rows`;
    const manifest = {
      apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: PLAN, namespace: NAMESPACE },
      data: {
        plan: JSON.stringify(plan), table: plan.table,
        updated: new Date(now).toISOString(), source_updated: state.data.updated ?? '',
      },
    };
    let body = JSON.stringify(manifest);
    const dropped = Buffer.byteLength(body) > MAX_PLAN_BYTES;
    if (dropped) {
      manifest.data.plan = JSON.stringify({ error: DROPPED });
      manifest.data.table = `${count} (plan ${DROPPED})`;
      body = JSON.stringify(manifest);
    }
    if (performance.now() >= deadline) expire();
    await kubectl(['apply', '--server-side', `--field-manager=${PLAN}`, '-f', '-'], signal, body);
    log(`published ${count}${dropped ? ` (${DROPPED})` : ''}${orders === null ? ' with work orders unreadable' : ''}`);
  } catch (error) {
    log(`skipped: ${error.message.replace(/\s+/g, ' ').slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
  }
}

if (import.meta.main) await publishOrderPlan();
