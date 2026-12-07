import { fenceOrder, planOrders } from './lane-orders.mjs';

const HEAD = /^[0-9a-f]{40}$/;
const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const CLASSES = new Set(['fix-check', 'agent-session']);
const LANES = new Set(['LANE-A', 'LANE-B-OWNER', 'LANE-B-AGENT', 'BLOCKED', 'EXCLUDED']);
const ACK_STATUS = new Map([['done', 'done'], ['failed', 'failed'], ['escalate', 'escalated']]);
const TERMINAL = new Set(ACK_STATUS.values());

const record = value => value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fullHead = value => typeof value === 'string' && value.length === 40 && HEAD.test(value);
const prNumber = value => Number.isSafeInteger(value) && value > 0;
const strings = value => Array.isArray(value) && Array.from(value).every(s => typeof s === 'string' && s.trim());
const timestamp = value => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const keyFor = (pr, head) => `wo-${pr}-${head}`;

function parse(value) {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function orderIdentity(order) {
  if (typeof order?.pr !== 'string') return false;
  const pr = Number(order?.pr);
  return prNumber(pr) && order.pr === String(pr) && fullHead(order.head) &&
    order.key === keyFor(pr, order.head) && DNS_LABEL.test(order.key);
}

function orderBrief(order) {
  return orderIdentity(order) && CLASSES.has(order.class) && strings(order.failing_checks) &&
    (order.class !== 'fix-check' || order.failing_checks.length > 0);
}

function filingStep(entry, orderData, receipts, now) {
  const key = entry.order_key;
  const result = (action, reason) => ({ key, action, reason });
  if (entry.action !== 'file') return result('skip', `plan action is ${entry.action}`);
  if (!record(receipts)) return result('wait', 'receipts unreadable');
  if (!record(orderData)) return result('wait', 'order store unreadable');

  const receipt = Object.hasOwn(receipts, key) ? receipts[key] : undefined;
  // Only a complete receipt can resume its order. Leave all other fences in place.
  const fence = fenceOrder(entry, orderData, Object.keys(receipts).filter(k => k !== key));
  if (!fence.write) return result('skip', fence.skip);

  const base = JSON.parse(fence.write.value);
  const order = {
    ...base, key, repo: 'thaynes43/haynes-ops', dispatch: 'ready', failing_checks: entry.failing_checks,
    created: entry.planned_at, updated: entry.planned_at, expires_at: entry.expires_at,
  };
  if (!orderBrief(order) || !timestamp(order.created) || !timestamp(order.expires_at) || !Number.isFinite(now)) {
    return result('wait', 'incomplete order facts');
  }
  if (Date.parse(order.expires_at) <= now) return result('skip', 'order intent expired');

  if (Object.hasOwn(receipts, key)) {
    const saved = parse(receipt);
    if (!orderBrief(saved) || saved.key !== key || saved.status !== 'pending' || saved.dispatch !== 'ready' ||
        saved.session != null || saved.ack != null || !timestamp(saved.created) || saved.updated !== saved.created ||
        !timestamp(saved.expires_at) ||
        Date.parse(saved.expires_at) <= now || saved.class !== order.class ||
        JSON.stringify(saved.failing_checks) !== JSON.stringify(order.failing_checks)) {
      return result('wait', 'orphan receipt cannot be resumed with these facts');
    }
    return { ...result('recover', 'orphan receipt'), writes: [{ operation: 'createOrder', key, value: receipt }] };
  }

  const value = JSON.stringify(order);
  return { key, action: 'file', writes: [
    { operation: 'appendReceipt', key, value }, { operation: 'createOrder', key, value },
  ] };
}

// Entries carry failing_checks from the same exact-head record that produced the plan.
// Receipts map each key to the immutable, single-encoded JSON of its intended order.
export function planFiling(planEntries, orderData, receipts, now) {
  return planEntries.map(entry => {
    const step = filingStep(entry, orderData, receipts, now);
    return step.writes ? { ...step, entry, now } : step;
  });
}

// readOrders returns {data, version}. Each write returns 'created' or 'exists'.
// createOrder may return 'conflict' for a stale version. Reads throw on failure.
// Both writes are atomic and create-only. Other replies/errors stop the batch.
export async function fileOrders(steps, store) {
  const results = [];
  let stopped = false;
  for (const step of steps) {
    const { key, entry, now } = step;
    if (stopped) {
      results.push({ key, action: 'wait', reason: 'earlier store error' });
      continue;
    }
    if (!step.writes) {
      results.push(step);
      continue;
    }

    let phase = 'read snapshots';
    try {
      let receipts = await store.readReceipts();
      let orders = await store.readOrders();
      if (!record(receipts) || !record(orders?.data) || !orders.version) throw new Error('unreadable snapshot');
      if (step.action === 'recover' && !Object.hasOwn(receipts, key)) throw new Error('receipt disappeared');
      let current = filingStep(entry, orders.data, receipts, now);
      if (current.action === 'file') {
        phase = 'append receipt';
        const receipt = current.writes[0];
        const appended = await store.appendReceipt(key, receipt.value);
        if (!['created', 'exists'].includes(appended)) throw new Error('unconfirmed append');

        phase = 'read after append';
        receipts = await store.readReceipts();
        orders = await store.readOrders();
        if (!record(receipts) || !Object.hasOwn(receipts, key) || !record(orders?.data) || !orders.version) {
          throw new Error('unconfirmed receipt or order snapshot');
        }
        current = filingStep(entry, orders.data, receipts, now);
      }
      if (current.action !== 'recover') {
        results.push({ key, action: current.action, reason: current.reason });
        continue;
      }

      phase = 'create order';
      const created = await store.createOrder(key, current.writes[0].value, orders.version);
      if (!['created', 'exists', 'conflict'].includes(created)) throw new Error('unconfirmed create');
      results.push({ key, action: created === 'created' ? 'filed' : 'noop',
        reason: created === 'created' ? (step.action === 'recover' ? 'recovered orphan receipt' : 'order created') : created });
    } catch {
      results.push({ key, action: 'error', reason: `store error during ${phase}` });
      stopped = true;
    }
  }
  return results;
}

// 'start' is a proposal. Only the runner that atomically claims the order may send one create.
export function decideRun(order, facts = {}) {
  const wait = reason => ({ action: 'wait', reason });
  if (!orderIdentity(order)) return wait('order identity unreadable');
  if (TERMINAL.has(order.status)) return wait(`order is ${order.status}`);
  if (facts.prOpen === false) return { action: 'supersede', reason: 'PR closed' };
  if (facts.prOpen !== true || !fullHead(facts.currentHead)) return wait('current PR head unreadable');
  if (facts.currentHead !== order.head) return { action: 'supersede', reason: 'PR head moved' };
  if (!timestamp(order.expires_at) || !Number.isFinite(facts.now)) return wait('order expiry unreadable');
  if (Date.parse(order.expires_at) <= facts.now) return { action: 'expire', reason: 'order expired' };
  if (order.status !== 'pending' || order.dispatch !== 'ready' || order.session != null) return wait(`order is ${order.status}`);
  if (!orderBrief(order)) return wait('order brief data unreadable');

  const { key: name, head } = order;
  const { sessions, createsThisHour } = facts;
  if (!Array.isArray(sessions) || Array.from(sessions).some(s => !record(s) ||
      typeof s.name !== 'string' || s.name.trim() !== s.name || !DNS_LABEL.test(s.name) || typeof s.active !== 'boolean' ||
      (s.idempotencyKey != null && typeof s.idempotencyKey !== 'string'))) return wait('session list unreadable');
  if (sessions.some(s => s.name === name || s.idempotencyKey === name || s.name.startsWith(`${name}-`))) {
    return wait('session for this order already exists');
  }
  if (sessions.some(s => s.active)) return wait('caller already has a concurrent session');
  if (!Number.isSafeInteger(createsThisHour) || createsThisHour < 0) return wait('hourly create count unreadable');
  if (createsThisHour >= 1) return wait('hourly create limit reached');

  return { action: 'start', name, data: {
    pr: Number(order.pr), head, order_class: order.class, failing_checks: [...order.failing_checks],
  } };
}

// The adapter verifies report provenance, then commits the state and acknowledgement together.
export function applyAck(order, report) {
  if (!orderIdentity(order) || order.session !== order.key || report?.session !== order.session ||
      report.head !== order.head || !ACK_STATUS.has(report.outcome)) return { action: 'reject' };
  const status = ACK_STATUS.get(report.outcome);
  if (order.ack === report.outcome && order.status === status) return { action: 'noop' };
  if (order.status !== 'claimed' || order.ack != null) return { action: 'reject' };
  return { action: 'apply', order: { ...order, status, ack: report.outcome } };
}

function completeRecords(records, expectedPrs) {
  if (!Array.isArray(records) || !Array.isArray(expectedPrs) || records.length !== expectedPrs.length) return false;
  const remaining = new Set(expectedPrs);
  return remaining.size === records.length && Array.from(records).every(r =>
    record(r) && prNumber(r.pr) && remaining.delete(r.pr) && fullHead(r.head) &&
    LANES.has(r.lane) && typeof r.class === 'string' && r.class.trim() &&
    ((r.lane === 'LANE-A' && r.checks == null) || (record(r.checks) &&
      ['pending', 'missing', 'failing'].every(k => strings(r.checks[k])) &&
      (!Object.hasOwn(r.checks, 'stale') || strings(r.checks.stale)))) &&
    (r.findings == null || strings(r.findings)) &&
    (r.files == null || (strings(r.files) && !r.files.includes('<file list truncated>'))) &&
    (r.retry?.history == null || (Array.isArray(r.retry.history) && r.retry.history.every(record))));
}

// The publisher must compare-and-set the returned version (null means create-only).
// expectedPrs comes from a complete, independently read source inventory, never the records array.
export function preparePlanPublication({ records, expectedPrs, orderData, previous, startedAt, sourceUpdated, cap = 128_000 }) {
  const keep = reason => ({ action: 'keep', reason });
  if (!timestamp(startedAt) || !Number.isSafeInteger(cap) || cap < 1) return keep('invalid publication limits');
  if (!completeRecords(records, expectedPrs)) return keep('incomplete records snapshot');
  if (!record(orderData)) return keep('order store unreadable');
  const prior = parse(previous?.value);
  if (previous !== null && (!previous?.version || !timestamp(prior?.started_at) ||
      (prior.status !== 'oversize' && (!Array.isArray(prior.entries) || !Array.isArray(prior.retained ?? []))))) {
    return keep('previous plan unreadable');
  }
  if (prior && prior.started_at >= startedAt) return keep('previous plan is as recent or newer');

  const metadata = { started_at: startedAt, ...(timestamp(sourceUpdated) ? { source_updated: sourceUpdated } : {}) };
  const fits = value => Buffer.byteLength(value, 'utf8') <= cap;
  const full = JSON.stringify({ ...metadata, ...planOrders(records, orderData, prior, Date.parse(startedAt)) });
  const value = fits(full) ? full : JSON.stringify({ started_at: startedAt, status: 'oversize' });
  return fits(value) ? { action: 'write', expectedVersion: previous?.version ?? null, value } : keep('plan exceeds cap');
}
