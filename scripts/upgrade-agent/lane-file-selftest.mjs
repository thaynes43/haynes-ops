#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyAck, decideRun, fileOrders, planFiling, preparePlanPublication } from '../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/lane-file.mjs';
import { planOrders } from '../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/lane-orders.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const snapshot = fixture('lane-order-records-20261207');
const scenario = fixture('lane-file-scenarios-20261207');
const now = Date.parse(snapshot.at);
const broken = snapshot.records.find(r => r.pr === scenario.pr);
const key = `wo-${scenario.pr}-${scenario.head}`;
const nextKey = `wo-${scenario.pr}-${scenario.next_head}`;
const facts = (overrides = {}) => ({
  prOpen: true, currentHead: scenario.head, sessions: [], createsThisHour: 0, now, ...overrides,
});

function memoryStore() {
  const data = {};
  const receipts = {};
  const writes = [];
  let version = 1;
  return {
    data, receipts, writes,
    readReceipts: () => ({ ...receipts }),
    readOrders: () => ({ data: { ...data }, version }),
    appendReceipt(k, value) {
      if (Object.hasOwn(receipts, k)) return 'exists';
      receipts[k] = value;
      writes.push(['receipt', k]);
      return 'created';
    },
    createOrder(k, value, expectedVersion) {
      assert.equal(receipts[k], value, 'receipt must already exist and match the order');
      if (Object.hasOwn(data, k)) return 'exists';
      if (expectedVersion !== version) return 'conflict';
      data[k] = value;
      version++;
      writes.push(['order', k]);
      return 'created';
    },
  };
}

function plan(record = broken, data = {}, previous = null) {
  const preview = planOrders([record], data, previous, now);
  const failingNames = record.checks.failing.map(check => check.replace(/ \((FAILURE|TIMED_OUT|CANCELLED|ACTION_REQUIRED|STARTUP_FAILURE|ERROR)\)$/, ''));
  const entries = preview.entries.map(entry => ({
    ...entry, ...(entry.head === record.head ? { failing_checks: failingNames } : {}),
  }));
  return { ...preview, entries };
}

const steps = (store, preview = plan(), at = now) => planFiling(preview.entries, store.data, store.receipts, at);
const order = () => JSON.parse(steps(memoryStore())[0].writes[1].value);
const claimed = () => ({ ...order(), status: 'claimed', dispatch: 'reserved', session: key });
const report = (overrides = {}) => ({ session: key, head: scenario.head, outcome: 'done', ...overrides });

test('current head: PR 4757 files receipt then full-head fix-check and proposes one start', async () => {
  const store = memoryStore();
  const proposals = steps(store);
  assert.equal(broken.head, scenario.head);
  assert.deepEqual(broken.checks.failing, scenario.failing_checks.map(name => `${name} (FAILURE)`));
  assert.deepEqual(proposals[0].writes.map(write => [write.operation, write.key]), [
    ['appendReceipt', key], ['createOrder', key],
  ]);
  assert.deepEqual(await fileOrders(proposals, store), [{ key, action: 'filed', reason: 'order created' }]);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
  const filed = JSON.parse(store.data[key]);
  assert.deepEqual(decideRun(filed, facts()), { action: 'start', name: key, data: {
    pr: scenario.pr, head: scenario.head, order_class: 'fix-check', failing_checks: scenario.failing_checks,
  } });
  assert.deepEqual(decideRun(filed, facts({ sessions: [{ name: key, active: false }] })),
    { action: 'wait', reason: 'session for this order already exists' });
  assert.equal(decideRun(claimed(), facts()).action, 'wait');
});

test('current head: racing start proposals spend one atomic claim, even if the session list is empty later', () => {
  let saved = { version: 1, order: order() };
  function reserve(expectedVersion, proposal) {
    if (expectedVersion !== saved.version || proposal.action !== 'start') return false;
    saved = { version: saved.version + 1, order: claimed() };
    return true;
  }
  const firstRead = saved;
  const secondRead = saved;
  const first = decideRun(firstRead.order, facts());
  const second = decideRun(secondRead.order, facts());
  assert.equal(reserve(firstRead.version, first), true);
  assert.equal(reserve(secondRead.version, second), false);
  assert.deepEqual(decideRun(saved.order, facts()), { action: 'wait', reason: 'order is claimed' });
});

test('stale: moved or closed head supersedes, and only the new head can file next', async () => {
  const store = memoryStore();
  const oldPlan = plan();
  await fileOrders(steps(store, oldPlan), store);
  const old = JSON.parse(store.data[key]);
  const current = facts({ currentHead: scenario.next_head });
  assert.deepEqual(decideRun(old, current), { action: 'supersede', reason: 'PR head moved' });
  assert.deepEqual(decideRun(old, facts({ prOpen: false, currentHead: null })), { action: 'supersede', reason: 'PR closed' });
  const newRecord = { ...broken, head: scenario.next_head };
  assert.equal(plan(newRecord, store.data, oldPlan).entries.find(e => e.head === scenario.next_head).action, 'defer');

  // The runner adapter persists supersede with a terminal status recognized by the planner.
  store.data[key] = JSON.stringify({ ...old, status: 'failed', disposition: 'superseded', updated: snapshot.at });
  const nextPlan = plan(newRecord, store.data, oldPlan);
  assert.equal(nextPlan.entries.find(e => e.action === 'file').supersedes, key);
  await fileOrders(steps(store, nextPlan), store);
  await fileOrders(steps(store, nextPlan), store);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key], ['receipt', nextKey], ['order', nextKey]]);
  assert.equal(decideRun(JSON.parse(store.data[nextKey]), current).name, nextKey);
  assert.equal(decideRun(JSON.parse(store.data[key]), facts()).action, 'wait', 'even if the old head returns');
});

test('pending: pending, claimed, exact or suffixed session, hourly quota and concurrent wo session wait', () => {
  const filed = order();
  for (const [candidate, overrides, reason] of [
    [{ ...filed, dispatch: undefined }, {}, 'order is pending'],
    [claimed(), {}, 'order is claimed'],
    [filed, { sessions: [{ name: key, active: true }] }, 'session for this order already exists'],
    [filed, { sessions: [{ name: `${key}-2`, active: false }] }, 'session for this order already exists'],
    [filed, { createsThisHour: 1 }, 'hourly create limit reached'],
    [filed, { sessions: [{ name: scenario.other_session, active: true }] }, 'caller already has a concurrent session'],
    [filed, { sessions: [{ name: scenario.other_session }] }, 'session list unreadable'],
    [filed, { currentHead: null }, 'current PR head unreadable'],
  ]) {
    assert.deepEqual(decideRun(candidate, facts(overrides)), { action: 'wait', reason });
  }
  assert.equal(decideRun(filed, facts({ sessions: [{ name: scenario.other_session, active: false }] })).action, 'start');
});

test('expiry: an unstarted order expires exactly at its deadline and cannot create a session', () => {
  const filed = order();
  const expires = Date.parse(filed.expires_at);
  assert.equal(decideRun(filed, facts({ now: expires - 1 })).action, 'start');
  assert.deepEqual(decideRun(filed, facts({ now: expires })), { action: 'expire', reason: 'order expired' });
});

test('no double file (i): a repeated pass skips without overwriting the existing order', async () => {
  const store = memoryStore();
  const first = steps(store);
  await fileOrders(first, store);
  store.data[key] = JSON.stringify(claimed());
  const afterClaim = store.data[key];
  assert.deepEqual(await fileOrders(first, store), [{ key, action: 'skip', reason: 'order key already exists' }]);
  assert.equal(store.data[key], afterClaim);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
});

test('no double file (ii): crash after receipt reports orphan and resumes only its original order write', async () => {
  const store = memoryStore();
  const first = steps(store);
  await fileOrders(first, { ...store, createOrder() { throw new Error('crash before order'); } });
  assert.deepEqual(store.writes, [['receipt', key]]);
  const retry = steps(store);
  assert.deepEqual([retry[0].action, retry[0].reason], ['recover', 'orphan receipt']);
  assert.deepEqual(retry[0].writes, [{ operation: 'createOrder', key, value: store.receipts[key] }]);
  assert.deepEqual(await fileOrders(retry, store), [{ key, action: 'filed', reason: 'recovered orphan receipt' }]);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
});

test('no double file: changed evidence and expired orphans stay spent without replay', () => {
  const store = memoryStore();
  const [{ writes }] = steps(store);
  store.appendReceipt(key, writes[0].value);
  const later = plan({ ...broken, checks: { ...broken.checks, failing: ['different check'] } });
  assert.equal(steps(store, later)[0].action, 'wait');
  const priorExpiry = Date.parse(order().expires_at);
  const renewed = plan();
  renewed.entries[0].expires_at = new Date(priorExpiry + 86400e3).toISOString();
  assert.equal(steps(store, renewed, priorExpiry)[0].action, 'wait');
  assert.deepEqual(store.writes, [['receipt', key]]);
});

test('no double file (iii): a lost order-write reply leaves one order and stops the rest of the batch', async () => {
  const store = memoryStore();
  const first = steps(store);
  const second = steps(store, plan({ ...broken, pr: broken.pr + 1 }));
  const results = await fileOrders([...first, ...second], { ...store, createOrder(...args) {
    store.createOrder(...args);
    throw new Error('lost reply');
  } });
  assert.deepEqual(results, [
    { key, action: 'error', reason: 'store error during create order' },
    { key: second[0].key, action: 'wait', reason: 'earlier store error' },
  ]);
  assert.deepEqual(await fileOrders(first, store), [{ key, action: 'skip', reason: 'order key already exists' }]);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
});

// The two receipt writes must precede their own order writes, so four steps have six legal schedules.
const schedules = ['AABB', 'ABAB', 'ABBA', 'BAAB', 'BABA', 'BBAA'];
for (const schedule of schedules) {
  test(`no double file (iv): two filers in write order ${schedule}`, async () => {
    const store = memoryStore();
    const planned = steps(store);
    const turns = [...schedule].map(filer => ({ filer, ...Promise.withResolvers() }));
    let release = 0;
    turns[0].resolve();
    const observed = [];

    async function run(filer) {
      const [receiptTurn, orderTurn] = turns.filter(turn => turn.filer === filer);
      async function write(turn, operation, args) {
        await turn.promise;
        assert.equal(turns[release], turn);
        observed.push(filer);
        const result = store[operation](...args);
        turns[++release]?.resolve();
        return result;
      }
      return fileOrders(planned, {
        // Keep both filers on the same read version to exercise create-only even
        // when the competing insert is not visible in the read snapshot.
        ...store, readOrders: () => ({ data: {}, version: 1 }),
        appendReceipt: (...args) => write(receiptTurn, 'appendReceipt', args),
        createOrder: (...args) => write(orderTurn, 'createOrder', args),
      });
    }

    const results = (await Promise.all([run('A'), run('B')])).flat();
    assert.equal(observed.join(''), schedule);
    assert.deepEqual(results.map(row => row.action).sort(), ['filed', 'noop']);
    assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
    assert.equal(store.data[key], store.receipts[key]);
  });
}

test('no double file (v): unreadable receipts cause zero writes', async () => {
  const store = memoryStore();
  const planned = steps(store);
  assert.deepEqual(planFiling(plan().entries, {}, null, now), [{ key, action: 'wait', reason: 'receipts unreadable' }]);
  for (const readReceipts of [() => null, () => { throw new Error('unreadable'); }]) {
    assert.deepEqual(await fileOrders(planned, { ...store, readReceipts }),
      [{ key, action: 'error', reason: 'store error during read snapshots' }]);
  }
  assert.deepEqual(store.writes, []);
});

test('no double file: a stale order version is a no-op and the receipt can resume next pass', async () => {
  const store = memoryStore();
  const first = steps(store);
  const other = steps(store, plan({ ...broken, pr: broken.pr + 1 }));
  const competingStore = { ...store, async createOrder(...args) {
    await fileOrders(other, store);
    return store.createOrder(...args);
  } };
  assert.deepEqual(await fileOrders(first, competingStore), [{ key, action: 'noop', reason: 'conflict' }]);
  assert.equal(Object.hasOwn(store.data, key), false);
  assert.deepEqual(await fileOrders(steps(store), store), [{ key, action: 'filed', reason: 'recovered orphan receipt' }]);
  assert.equal(store.writes.filter(([_, written]) => written === key).length, 2);
});

test('duplicate acknowledgement: terminal report applies once, wrong head or session is rejected', () => {
  const initial = claimed();
  for (const [outcome, status] of [['done', 'done'], ['failed', 'failed'], ['escalate', 'escalated']]) {
    const ack = report({ outcome });
    const next = applyAck(initial, ack);
    assert.deepEqual(next, { action: 'apply', order: { ...initial, status, ack: outcome } });
    assert.deepEqual(applyAck(next.order, ack), { action: 'noop' });
  }
  assert.deepEqual(applyAck(initial, report({ head: scenario.next_head })), { action: 'reject' });
  assert.deepEqual(applyAck(initial, report({ session: scenario.other_session })), { action: 'reject' });
  assert.deepEqual(applyAck(order(), report()), { action: 'reject' });
  const { order: failed } = applyAck(initial, report({ outcome: 'failed' }));
  assert.deepEqual(applyAck(failed, report()), { action: 'reject' });
  assert.equal(initial.status, 'claimed');
});

const publication = scenario.publication;
const prepare = (overrides = {}) => preparePlanPublication({
  records: [broken], expectedPrs: [scenario.pr], orderData: {}, previous: null,
  startedAt: publication.older, ...overrides,
});

test('plan quality: size fallback fits its cap with a huge source_updated or keeps the prior value', () => {
  const records = Array.from({ length: 350 }, (_, i) => ({
    ...broken, pr: i + 1, reason: 'é'.repeat(300),
  }));
  const input = { records, expectedPrs: records.map(r => r.pr), sourceUpdated: 'x'.repeat(publication.oversized_source_bytes) };
  const { action, value } = prepare({ ...input, cap: publication.cap });
  assert.equal(action, 'write');
  assert.ok(Buffer.byteLength(value, 'utf8') <= publication.cap);
  assert.deepEqual(JSON.parse(value), { started_at: publication.older, status: 'oversize' });
  assert.deepEqual(prepare({ ...input, cap: 1 }), { action: 'keep', reason: 'plan exceeds cap' });
});

test('plan quality: partial and truncated arrays keep a good previous plan', () => {
  const prior = prepare({ startedAt: publication.prior });
  assert.equal(prior.action, 'write');
  const previous = Object.freeze({ version: '1', value: prior.value });
  const complete = [broken, { ...broken, pr: broken.pr + 1 }];
  const expectedPrs = complete.map(r => r.pr);
  for (const [records, inventory] of [
    [scenario.partial_records, [scenario.pr]],
    [complete.slice(0, 1), expectedPrs],
    [[broken, broken], expectedPrs],
    [[{ ...broken, files: ['<file list truncated>'] }], [scenario.pr]],
    [[], undefined],
  ]) {
    assert.deepEqual(prepare({ records, expectedPrs: inventory, previous }),
      { action: 'keep', reason: 'incomplete records snapshot' });
  }
  assert.equal(prepare({ records: complete, expectedPrs, previous }).expectedVersion, '1');
});

test('plan quality: an earlier run cannot overwrite a later plan after either an early or late read', () => {
  const prior = prepare({ startedAt: publication.prior });
  let saved = { version: 1, value: prior.value };
  const oldWrite = prepare({ previous: saved, startedAt: publication.older });
  const newWrite = prepare({ previous: saved, startedAt: publication.newer });
  function compareAndSet(proposal) {
    if (proposal.expectedVersion !== saved.version) return false;
    saved = { version: saved.version + 1, value: proposal.value };
    return true;
  }
  assert.equal(compareAndSet(newWrite), true);
  assert.equal(compareAndSet(oldWrite), false);
  assert.deepEqual(prepare({ previous: saved, startedAt: publication.older }),
    { action: 'keep', reason: 'previous plan is as recent or newer' });
  assert.equal(JSON.parse(saved.value).started_at, publication.newer);
});

test('offline guard: no Kustomization or HelmRelease references lane-file.mjs and it imports only the planner', () => {
  const root = new URL('../../', import.meta.url);
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: fileURLToPath(root), encoding: 'utf8',
  }).split('\0');
  for (const path of paths.filter(p => /(?:\.ya?ml|(?:^|\/)Kustomization)$/.test(p))) {
    const yaml = readFileSync(new URL(path, root), 'utf8');
    if (/(?:^|\/)kustomization\.ya?ml$|(?:^|\/)Kustomization$/.test(path) || /^\s*kind:\s*["']?HelmRelease["']?\s*$/m.test(yaml)) {
      assert.doesNotMatch(yaml, /lane-file\.mjs/, path);
    }
  }
  const source = readFileSync(new URL('kubernetes/main/apps/upgrade-agent/shepherd/app/resources/lane-file.mjs', root), 'utf8');
  assert.deepEqual(source.match(/^\s*(?:import|export\b[^;]*\bfrom\b)[ \t]+.*$/gm), [
    "import { fenceOrder, planOrders } from './lane-orders.mjs';",
  ]);
  assert.doesNotMatch(source, /\b(?:import\s*\(|require\s*\(|getBuiltinModule|kubectl\b)/);
});
