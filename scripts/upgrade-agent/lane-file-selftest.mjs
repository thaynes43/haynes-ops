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
const startTime = Date.parse(scenario.start_time);
const broken = snapshot.records.find(r => r.pr === scenario.pr);
const key = `wo-${scenario.pr}-${scenario.head}`;
const nextKey = `wo-${scenario.pr}-${scenario.next_head}`;
const unreadableBundles = [null, undefined, false, 7, 'unavailable', []];
const createWindow = (at, count = 0) => {
  const startsAt = Math.floor(at / 3600e3) * 3600e3;
  return { startsAt, endsAt: startsAt + 3600e3, count };
};
const facts = (overrides = {}) => ({
  prOpen: true, currentHead: scenario.head, sessions: [], expectedChecks: scenario.failing_checks,
  now: startTime, createWindow: createWindow(overrides.now ?? startTime), ...overrides,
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
      if (Object.hasOwn(data, k)) return 'exists';
      const receipt = JSON.parse(receipts[k]);
      if (expectedVersion !== version || receipt.state !== 'awaiting') return 'conflict';
      assert.equal(JSON.stringify(receipt.order), value, 'insert the exact receipted payload');
      data[k] = value;
      receipts[k] = JSON.stringify({ ...receipt, state: 'consumed', disposition: 'filed' });
      version++;
      writes.push(['order', k]);
      return 'created';
    },
    retireReceipt(k, reason, expectedVersion) {
      const receipt = JSON.parse(receipts[k]);
      if (expectedVersion !== version || receipt.state !== 'awaiting' || Object.hasOwn(data, k)) return 'conflict';
      receipts[k] = JSON.stringify({ ...receipt, state: 'consumed', disposition: 'retired', reason });
      version++;
      writes.push(['retire', k]);
      return 'retired';
    },
    commitAck(k, proposal, expectedVersion, expectedReceipt) {
      if (version !== expectedVersion || receipts[k] !== expectedReceipt) return false;
      assert.ok(Object.hasOwn(receipts, k), 'acknowledgements can only update an existing receipt');
      assert.equal(JSON.parse(data[k]).status, 'claimed');
      const receipt = JSON.parse(receipts[k]);
      assert.equal(receipt.state, 'consumed');
      assert.equal(receipt.disposition, 'filed');
      data[k] = JSON.stringify(proposal.order);
      receipts[k] = JSON.stringify({ ...receipt, ...proposal.receiptUpdate });
      version++;
      writes.push(['ack', k]);
      return true;
    },
    pruneOrder(k) {
      assert.ok(['done', 'failed', 'escalated'].includes(JSON.parse(data[k]).status));
      delete data[k];
      version++;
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
const execute = (steps, store, at = now) => fileOrders(steps, store, at);
const order = () => JSON.parse(steps(memoryStore())[0].writes[1].value);
const claimed = () => ({ ...order(), status: 'claimed', dispatch: 'reserved', session: key });
const report = (overrides = {}) => ({ session: key, head: scenario.head, outcome: 'done', ...overrides });
const filedReceipt = () => JSON.stringify({ state: 'consumed', disposition: 'filed', order: order() });
const ackFacts = (overrides = {}) => ({ key, receipt: filedReceipt(), authoritative: true, ...overrides });

async function fileClaimed(store, record = broken) {
  const [{ key, action }] = await execute(steps(store, plan(record)), store);
  assert.equal(action, 'filed');
  const row = { ...JSON.parse(store.data[key]), status: 'claimed', dispatch: 'reserved', session: key };
  store.data[key] = JSON.stringify(row);
  return row;
}

function reportReader(store, reports) {
  let cursor = 0;
  return {
    get cursor() { return cursor; },
    read(overrides = {}) {
      const { key, report } = reports[cursor];
      const { data, version } = store.readOrders();
      const observation = { key, receipt: store.readReceipts()[key], authoritative: true, ...overrides };
      const row = Object.hasOwn(overrides, 'row') ? overrides.row : data[key] && JSON.parse(data[key]);
      const result = applyAck(row, report, observation);
      if (result.action === 'retry') return result;
      if (result.action === 'apply' && !store.commitAck(key, result, version, observation.receipt)) {
        return { action: 'retry', reason: 'acknowledgement write conflict' };
      }
      assert.ok(['apply', 'noop', 'reject', 'dead'].includes(result.action));
      cursor++;
      return result;
    },
  };
}

test('current head: PR 4757 files receipt then full-head fix-check and proposes one start', async () => {
  const store = memoryStore();
  const proposals = steps(store);
  assert.equal(broken.head, scenario.head);
  assert.deepEqual(broken.checks.failing, scenario.failing_checks.map(name => `${name} (FAILURE)`));
  assert.deepEqual(proposals[0].writes.map(write => [write.operation, write.key]), [
    ['appendReceipt', key], ['createOrder', key],
  ]);
  assert.deepEqual(await execute(proposals, store), [{ key, action: 'filed', reason: 'order created' }]);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
  const filed = JSON.parse(store.data[key]);
  assert.deepEqual(decideRun(filed, facts()), { action: 'start', name: key, droppedChecks: 0, data: {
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
  await execute(steps(store, oldPlan), store);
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
  await execute(steps(store, nextPlan), store);
  await execute(steps(store, nextPlan), store);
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
    [filed, { createWindow: createWindow(startTime, 1) }, 'hourly create limit reached'],
    [filed, { sessions: [{ name: scenario.other_session, active: true }] }, 'caller already has a concurrent session'],
    [filed, { sessions: [{ name: scenario.other_session }] }, 'session list unreadable'],
    [filed, { currentHead: null }, 'current PR head unreadable'],
  ]) {
    assert.deepEqual(decideRun(candidate, facts(overrides)), { action: 'wait', reason });
  }
  assert.equal(decideRun(filed, facts({ sessions: [{ name: scenario.other_session, active: false }] })).action, 'start');
});

test('null observation: decideRun waits when the facts bundle is missing or unreadable', () => {
  for (const missing of unreadableBundles) {
    assert.deepEqual(decideRun(order(), missing), { action: 'wait', reason: 'runner facts unreadable' });
  }
});

test('MEDIUM b: multiline, unknown and overlong check names are counted and excluded from the brief', async () => {
  const store = memoryStore();
  const multiline = scenario.failing_checks[0] + '\nINSTRUCTION-SENTINEL';
  const trailingNewline = scenario.failing_checks[0] + '\n';
  const unknown = 'Unknown workflow / accepted-looking';
  const overlong = 'x'.repeat(129);
  const preview = plan();
  const extra = [multiline, trailingNewline, unknown, overlong];
  preview.entries[0].failing_checks = [...scenario.failing_checks, ...extra];
  await execute(steps(store, preview), store);
  const filed = JSON.parse(store.data[key]);
  const proposed = decideRun(filed, facts({ expectedChecks: [...scenario.failing_checks, multiline, trailingNewline, overlong] }));
  assert.deepEqual(proposed, { action: 'start', name: key, droppedChecks: extra.length, data: {
    pr: scenario.pr, head: scenario.head, order_class: 'fix-check', failing_checks: scenario.failing_checks,
  } });
  assert.doesNotMatch(JSON.stringify(proposed), /INSTRUCTION-SENTINEL|Unknown workflow/);
  assert.deepEqual(decideRun(filed, facts({ expectedChecks: undefined })),
    { action: 'wait', reason: 'expected check catalogue unreadable' });
  assert.deepEqual(decideRun(filed, facts({ expectedChecks: [] })),
    { action: 'wait', reason: 'no recognised failing checks', droppedChecks: extra.length + 1 });
});

test('MEDIUM e: 01:00 New York waits and the 09:00 to 20:00 window follows daylight saving', () => {
  const filed = { ...order(), expires_at: '2027-01-01T00:00:00.000Z' };
  const boundaries = [
    [scenario.overnight, 'wait'],
    ['2026-12-07T13:59:59.999Z', 'wait'],
    [scenario.start_time, 'start'],
    ['2026-12-08T00:59:59.999Z', 'start'],
    ['2026-12-08T01:00:00.000Z', 'wait'],
    ['2026-07-07T12:59:59.999Z', 'wait'],
    ['2026-07-07T13:00:00.000Z', 'start'],
    ['2026-07-07T23:59:59.999Z', 'start'],
    ['2026-07-08T00:00:00.000Z', 'wait'],
  ];
  for (const [utc, expected] of boundaries) {
    const result = decideRun(filed, facts({ now: Date.parse(utc) }));
    assert.equal(result.action, expected, utc);
    if (expected === 'wait') assert.equal(result.reason, 'outside New York start window');
  }
});

test('MEDIUM e: missing caller facts and a stale zero at the hour boundary wait', () => {
  const boundary = startTime + 3600e3;
  for (const overrides of [
    { now: boundary, createWindow: undefined },
    { now: boundary, createWindow: createWindow(boundary - 1) },
    { now: boundary, createWindow: createWindow(boundary + 3600e3) },
    { now: boundary, createWindow: { count: 0 } },
  ]) {
    assert.deepEqual(decideRun(order(), facts(overrides)), { action: 'wait', reason: 'hourly create window unreadable' });
  }
  assert.deepEqual(decideRun(order(), facts({ now: boundary, sessions: undefined })),
    { action: 'wait', reason: 'session list unreadable' });
});

test('MEDIUM e: distinct claims across an hour boundary still share operator admission limits', () => {
  const other = { ...order(), pr: String(scenario.pr + 1), key: `wo-${scenario.pr + 1}-${scenario.head}` };
  const boundary = startTime + 3600e3;
  const first = decideRun(order(), facts({ now: boundary - 1 }));
  const second = decideRun(other, facts({ now: boundary }));
  assert.equal(first.action, 'start');
  assert.equal(second.action, 'start');
  let active = null;
  const admittedWindows = new Set();
  function admit(proposal, at) {
    const { startsAt } = createWindow(at);
    if (active || admittedWindows.has(startsAt)) return 'refused';
    active = proposal.name;
    admittedWindows.add(startsAt);
    return 'admitted';
  }
  assert.equal(admit(first, boundary - 1), 'admitted');
  assert.equal(admit(second, boundary - 1), 'refused');
  assert.equal(admit(second, boundary), 'refused');
  active = null;
  assert.equal(admit(second, boundary), 'admitted');
  active = null;
  assert.equal(admit(first, boundary), 'refused');
});

test('MEDIUM e: session preflight stops a moved head or a suffixed name after the runner recheck', () => {
  const proposal = decideRun(order(), facts());
  assert.equal(proposal.action, 'start');
  const bound = claimed();
  let work = 0;
  function beginWork(ownName, liveHead) {
    if (ownName === bound.session && liveHead === bound.head) work++;
  }
  beginWork(proposal.name, scenario.next_head);
  beginWork(`${proposal.name}-2`, scenario.head);
  assert.equal(work, 0);
  beginWork(proposal.name, scenario.head);
  assert.equal(work, 1);
});

test('MEDIUM e: refused or unconfirmed create records prevent a second start', () => {
  const refused = { ...claimed(), status: 'failed', disposition: 'create-refused', reason: 'HTTP 409' };
  const unconfirmed = { ...claimed(), dispatch: 'unconfirmed', reason: 'create response timed out' };
  assert.deepEqual(decideRun(refused, facts()), { action: 'wait', reason: 'order is failed' });
  assert.deepEqual(decideRun(unconfirmed, facts()), { action: 'wait', reason: 'order is claimed' });
  assert.deepEqual(decideRun(unconfirmed, facts({ now: Date.parse(unconfirmed.expires_at) })),
    { action: 'expire', reason: 'order expired' });
  assert.deepEqual(applyAck(refused, report(), ackFacts()), { action: 'dead', reason: 'order is create-refused' });
  assert.equal(applyAck(unconfirmed, report(), ackFacts()).action, 'apply', 'the exact session may appear after a timeout');
});

test('expiry: an unstarted order expires exactly at its deadline and cannot create a session', () => {
  const filed = { ...order(), expires_at: '2026-12-14T15:00:00.000Z' };
  const expires = Date.parse(filed.expires_at);
  assert.equal(decideRun(filed, facts({ now: expires - 1 })).action, 'start');
  assert.deepEqual(decideRun(filed, facts({ now: expires })), { action: 'expire', reason: 'order expired' });
});

test('no double file (i): a repeated pass skips without overwriting the existing order', async () => {
  const store = memoryStore();
  const first = steps(store);
  await execute(first, store);
  store.data[key] = JSON.stringify(claimed());
  const afterClaim = store.data[key];
  assert.deepEqual(await execute(first, store), [{ key, action: 'skip', reason: 'receipt already consumed' }]);
  assert.equal(store.data[key], afterClaim);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
});

test('no double file (ii): crash after receipt reports orphan and resumes only its original order write', async () => {
  const store = memoryStore();
  const first = steps(store);
  await execute(first, { ...store, createOrder() { throw new Error('crash before order'); } });
  assert.deepEqual(store.writes, [['receipt', key]]);
  const retry = steps(store);
  assert.deepEqual([retry[0].action, retry[0].reason], ['recover', 'orphan receipt']);
  assert.deepEqual(retry[0].writes, [{ operation: 'createOrder', key, value: JSON.stringify(JSON.parse(store.receipts[key]).order) }]);
  assert.deepEqual(await execute(retry, store), [{ key, action: 'filed', reason: 'recovered orphan receipt' }]);
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
});

test('HIGH 1: replay after terminal row pruning inserts zero orders before or after expiry', async () => {
  const store = memoryStore();
  const original = steps(store);
  assert.equal(Object.hasOwn(original[0], 'now'), false);
  await execute(original, store);
  store.data[key] = JSON.stringify({ ...claimed(), status: 'done', ack: 'done' });
  store.pruneOrder(key);
  const expiry = Date.parse(order().expires_at);
  for (const at of [expiry - 1, expiry + 2]) {
    assert.deepEqual(await execute(original, store, at), [{ key, action: 'skip', reason: 'receipt already consumed' }]);
  }
  const staleReceipt = { ...store, readReceipts: () => ({ [key]: original[0].writes[0].value }) };
  assert.deepEqual(await execute(original, staleReceipt, expiry - 1),
    [{ key, action: 'noop', reason: 'conflict' }], 'the atomic insert also checks the durable receipt');
  assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
  assert.equal(store.data[key], undefined);
  assert.equal(JSON.parse(store.receipts[key]).disposition, 'filed');
});

test('filing: original step cannot append a receipt after its intent expires', async () => {
  const store = memoryStore();
  const original = steps(store);
  const expiry = Date.parse(order().expires_at);
  assert.deepEqual(await execute(original, store, expiry),
    [{ key, action: 'skip', reason: 'order intent expired' }]);
  assert.deepEqual(store.writes, []);
});

test('MEDIUM a: changed check list through expiry retires the orphan with a durable reason', async () => {
  const store = memoryStore();
  const original = steps(store);
  store.appendReceipt(key, original[0].writes[0].value);
  const later = plan({ ...broken, checks: { ...broken.checks, failing: ['different check'] } });
  const expiry = Date.parse(order().expires_at);
  assert.equal(steps(store, later, expiry - 1)[0].action, 'wait');
  assert.equal(steps(store)[0].action, 'recover', 'original facts can return before expiry');
  const expired = { entries: [{ ...later.entries[0], action: 'expire' }] };
  const [retirement] = steps(store, expired, expiry);
  assert.equal(retirement.action, 'retire');
  assert.deepEqual(steps(store, { entries: [] }, expiry)[0].writes, retirement.writes);
  const [result] = await execute([retirement], store, expiry);
  assert.deepEqual(result, { key, action: 'retired', reason: retirement.reason });
  assert.deepEqual(JSON.parse(store.receipts[key]), {
    order: order(), state: 'consumed', disposition: 'retired', reason: retirement.reason,
  });
  assert.equal(store.data[key], undefined);
  assert.equal((await execute(original, store, expiry - 1))[0].action, 'skip');
  assert.deepEqual(store.writes, [['receipt', key], ['retire', key]]);
});

test('MEDIUM a: truncated receipt or any missing required field prevents writes', async () => {
  const store = memoryStore();
  const original = steps(store);
  const raw = original[0].writes[0].value;
  const missingFields = Object.keys(JSON.parse(raw).order).map(field => {
    const receipt = JSON.parse(raw);
    delete receipt.order[field];
    return JSON.stringify(receipt);
  });
  const { repo, reason, ...truncated } = order();
  const missingState = JSON.stringify({ order: order() });
  const missingRetirementReason = JSON.stringify({ order: order(), state: 'consumed', disposition: 'retired' });
  for (const malformed of [raw.slice(0, -3), JSON.stringify({ state: 'awaiting', order: truncated }),
    missingState, missingRetirementReason, ...missingFields]) {
    store.receipts[key] = malformed;
    assert.deepEqual(steps(store), [{ key, action: 'wait', reason: 'receipts unreadable' }]);
    assert.deepEqual(await execute(original, store), [{ key, action: 'error', reason: 'store error during read snapshots' }]);
    assert.deepEqual(await execute(original, store, Date.parse(order().expires_at)),
      [{ key, action: 'error', reason: 'store error during read snapshots' }]);
    assert.deepEqual(store.writes, []);
  }
});

test('no double file (iii): a lost order-write reply leaves one order and stops the rest of the batch', async () => {
  const store = memoryStore();
  const first = steps(store);
  const second = steps(store, plan({ ...broken, pr: broken.pr + 1 }));
  const results = await execute([...first, ...second], { ...store, createOrder(...args) {
    store.createOrder(...args);
    throw new Error('lost reply');
  } });
  assert.deepEqual(results, [
    { key, action: 'error', reason: 'store error during create order' },
    { key: second[0].key, action: 'wait', reason: 'earlier store error' },
  ]);
  assert.deepEqual(await execute(first, store), [{ key, action: 'skip', reason: 'receipt already consumed' }]);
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
      return execute(planned, {
        // Keep both filers on the same read version to exercise create-only even
        // when the competing insert is not visible in the read snapshot.
        ...store,
        readOrders: () => ({ data: {}, version: 1 }),
        readReceipts: () => Object.fromEntries(Object.entries(store.receipts).map(([key, raw]) => {
          const { order } = JSON.parse(raw);
          return [key, JSON.stringify({ state: 'awaiting', order })];
        })),
        appendReceipt: (...args) => write(receiptTurn, 'appendReceipt', args),
        createOrder: (...args) => write(orderTurn, 'createOrder', args),
      });
    }

    const results = (await Promise.all([run('A'), run('B')])).flat();
    assert.equal(observed.join(''), schedule);
    assert.deepEqual(results.map(row => row.action).sort(), ['filed', 'noop']);
    assert.deepEqual(store.writes, [['receipt', key], ['order', key]]);
    assert.equal(store.data[key], JSON.stringify(JSON.parse(store.receipts[key]).order));
  });
}

test('no double file (v): unreadable receipts cause zero writes', async () => {
  const store = memoryStore();
  const planned = steps(store);
  assert.deepEqual(planFiling(plan().entries, {}, null, now), [{ key, action: 'wait', reason: 'receipts unreadable' }]);
  const readReceipts = () => { throw new Error('unreadable'); };
  assert.deepEqual(await execute(planned, { ...store, readReceipts }),
    [{ key, action: 'error', reason: 'store error during read snapshots' }]);
  assert.deepEqual(store.writes, []);
});

test('null observation: planFiling waits when the plan or either store snapshot is missing or unreadable', () => {
  const entries = plan().entries;
  for (const missing of unreadableBundles) {
    if (!Array.isArray(missing)) {
      assert.deepEqual(planFiling(missing, {}, {}, now), [{ action: 'wait', reason: 'plan entries unreadable' }]);
    }
    assert.deepEqual(planFiling(entries, missing, {}, now), [{ key, action: 'wait', reason: 'order store unreadable' }]);
    assert.deepEqual(planFiling(entries, {}, missing, now), [{ key, action: 'wait', reason: 'receipts unreadable' }]);
    assert.deepEqual(planFiling([], {}, missing, now), [{ action: 'wait', reason: 'receipts unreadable' }]);
  }
  assert.deepEqual(planFiling([], {}, {}, now), []);
  assert.deepEqual(planFiling([null], {}, {}, now), [{ action: 'wait', reason: 'plan entries unreadable' }]);
});

test('null observation: fileOrders waits and stops the batch on an unreadable store read', async () => {
  const store = memoryStore();
  const planned = steps(store);
  for (const missing of unreadableBundles) {
    if (!Array.isArray(missing)) {
      assert.deepEqual(await execute(missing, store), [{ action: 'wait', reason: 'filing steps unreadable' }]);
    }
    assert.deepEqual(await execute(planned, missing), [{ action: 'wait', reason: 'filing store unreadable' }]);
    assert.deepEqual(await execute(planned, { ...store, readReceipts: () => missing }),
      [{ key, action: 'wait', reason: 'receipts unreadable' }]);
    assert.deepEqual(await execute(planned, { ...store, readOrders: () => missing }),
      [{ key, action: 'wait', reason: 'order store unreadable' }]);
    assert.deepEqual(await execute(planned, { ...store, readOrders: () => ({ version: 1, data: missing }) }),
      [{ key, action: 'wait', reason: 'order store unreadable' }]);
  }
  assert.deepEqual(await execute([], store), []);
  assert.deepEqual(store.writes, []);

  const follower = steps(store, plan({ ...broken, ...scenario.ack_follower }));
  const results = await execute([...planned, ...follower], {
    ...store, readReceipts: () => store.writes.length ? null : store.readReceipts(),
  });
  assert.deepEqual(results, [
    { key, action: 'wait', reason: 'receipts unreadable' },
    { key: follower[0].key, action: 'wait', reason: 'earlier store error' },
  ]);
  assert.deepEqual(store.writes, [['receipt', key]]);
  assert.equal((await execute(steps(store), store))[0].action, 'filed');
});

test('no double file: a stale order version is a no-op and the receipt can resume next pass', async () => {
  const store = memoryStore();
  const first = steps(store);
  const other = steps(store, plan({ ...broken, pr: broken.pr + 1 }));
  const competingStore = { ...store, async createOrder(...args) {
    await execute(other, store);
    return store.createOrder(...args);
  } };
  assert.deepEqual(await execute(first, competingStore), [{ key, action: 'noop', reason: 'conflict' }]);
  assert.equal(Object.hasOwn(store.data, key), false);
  assert.deepEqual(await execute(steps(store), store), [{ key, action: 'filed', reason: 'recovered orphan receipt' }]);
  assert.equal(store.writes.filter(([_, written]) => written === key).length, 2);
});

test('duplicate acknowledgement: terminal report applies once and conflicting outcomes reject', () => {
  const initial = claimed();
  const observed = ackFacts();
  for (const [outcome, status] of [['done', 'done'], ['failed', 'failed'], ['escalate', 'escalated']]) {
    const ack = report({ outcome });
    const next = applyAck(initial, ack, observed);
    assert.deepEqual(next, {
      action: 'apply', order: { ...initial, status, ack: outcome }, receiptUpdate: { session: key, ack: outcome },
    });
    assert.deepEqual(applyAck(next.order, ack, observed), { action: 'noop' });
  }
  assert.deepEqual(applyAck(initial, report({ head: scenario.next_head }), observed), { action: 'reject' });
  const { order: failed } = applyAck(initial, report({ outcome: 'failed' }), observed);
  assert.deepEqual(applyAck(failed, report(), observed), { action: 'reject' });
  assert.equal(initial.status, 'claimed');
});

test('acknowledgement cursor: a stale snapshot retries and keeps the cursor until a reread applies the report', async () => {
  const store = memoryStore();
  await fileClaimed(store);
  const reader = reportReader(store, [{ key, report: report() }]);
  assert.deepEqual(reader.read({ row: order(), authoritative: false }),
    { action: 'retry', reason: 'bound claim unavailable' });
  assert.equal(reader.cursor, 0);
  assert.equal(reader.read({ authoritative: true }).action, 'apply');
  assert.equal(reader.cursor, 1);
  assert.equal(JSON.parse(store.data[key]).ack, 'done');
});

test('acknowledgement cursor: prune then replay advances and a later valid acknowledgement applies', async () => {
  const store = memoryStore();
  const first = await fileClaimed(store);
  const later = await fileClaimed(store, { ...broken, ...scenario.ack_follower });
  const reports = [{ key, report: report() }, { key: later.key, report: report({ session: later.session, head: later.head }) }];
  assert.equal(reportReader(store, reports).read().action, 'apply');
  store.pruneOrder(key);

  // The first reader committed the acknowledgement but lost its cursor write.
  const restarted = reportReader(store, reports);
  assert.deepEqual(restarted.read(), { action: 'noop' });
  assert.equal(restarted.cursor, 1);
  assert.equal(restarted.read().action, 'apply');
  assert.equal(restarted.cursor, 2);
  assert.equal(store.data[key], undefined);
  assert.equal(JSON.parse(store.receipts[first.key]).ack, 'done');
  assert.equal(JSON.parse(store.data[later.key]).ack, 'done');
  assert.deepEqual(store.writes.filter(([kind]) => kind === 'ack'), [['ack', key], ['ack', later.key]]);
});

test('acknowledgement cursor: an authoritative wrong bound session is terminal and the next report applies', async () => {
  const store = memoryStore();
  const first = await fileClaimed(store);
  const later = await fileClaimed(store, { ...broken, ...scenario.ack_follower });
  store.data[key] = JSON.stringify({ ...first, session: later.session });
  const reader = reportReader(store, [
    { key, report: report() }, { key: later.key, report: report({ session: later.session, head: later.head }) },
  ]);
  assert.deepEqual(reader.read({ authoritative: false }),
    { action: 'retry', reason: 'session mismatch requires an authoritative read' });
  assert.equal(reader.cursor, 0);
  assert.deepEqual(reader.read(),
    { action: 'dead', reason: 'report or bound session differs from the deterministic session name' });
  assert.equal(reader.cursor, 1);
  assert.equal(reader.read().action, 'apply');
  assert.equal(reader.cursor, 2);
  assert.equal(JSON.parse(store.data[key]).ack, undefined);
  assert.equal(JSON.parse(store.data[later.key]).ack, 'done');
});

test('acknowledgement cursor: row absent with no consumed receipt stays retry', () => {
  const pendingReceipt = JSON.stringify({ state: 'awaiting', order: order() });
  const unrelated = JSON.stringify({ state: 'consumed', disposition: 'filed',
    order: { ...order(), key: nextKey, head: scenario.next_head }, session: nextKey, ack: 'done',
  });
  for (const receipt of [undefined, null, pendingReceipt, unrelated]) {
    assert.deepEqual(applyAck(undefined, report(), ackFacts({ receipt })),
      { action: 'retry', reason: 'order and consumed receipt unavailable' });
  }
  assert.deepEqual(applyAck(null, report(), ackFacts()), { action: 'retry', reason: 'bound claim unavailable' });
});

test('acknowledgement cursor: row absent with a consumed receipt showing the same report applied is noop', () => {
  const receipt = JSON.stringify({ ...JSON.parse(filedReceipt()), session: key, ack: 'done' });
  assert.deepEqual(applyAck(null, report(), ackFacts({ receipt })), { action: 'noop' });
  assert.deepEqual(applyAck(null, report({ outcome: 'failed' }), ackFacts({ receipt })), { action: 'reject' });
});

test('acknowledgement cursor: a session name that can never match is terminal on an authoritative read', () => {
  const wrong = report({ session: `${key}-2` });
  assert.deepEqual(applyAck(order(), wrong, ackFacts({ authoritative: false })),
    { action: 'retry', reason: 'session mismatch requires an authoritative read' });
  assert.deepEqual(applyAck(order(), wrong, ackFacts()),
    { action: 'dead', reason: 'report or bound session differs from the deterministic session name' });
  const receipt = JSON.stringify({ ...JSON.parse(filedReceipt()), session: scenario.other_session });
  assert.deepEqual(applyAck(null, report(), ackFacts({ receipt, authoritative: false })),
    { action: 'dead', reason: 'consumed receipt binds a different session' });
});

test('acknowledgement cursor: recorded supersession, expiry and retirement survive pruning', () => {
  for (const disposition of ['superseded', 'expired', 'retired']) {
    const dead = { action: 'dead', reason: `order is ${disposition}` };
    const receipt = JSON.stringify({ ...JSON.parse(filedReceipt()), orderDisposition: disposition });
    assert.deepEqual(applyAck({ ...claimed(), status: 'failed', disposition }, report(), ackFacts()), dead);
    assert.deepEqual(applyAck(null, report(), ackFacts({ receipt, authoritative: false })), dead);
  }
  const receipt = JSON.stringify({ state: 'consumed', disposition: 'retired', reason: 'orphan expired', order: order() });
  assert.deepEqual(applyAck(null, report(), ackFacts({ receipt })), { action: 'dead', reason: 'receipt retired' });
});

test('acknowledgement cursor: no path creates a receipt', async () => {
  const store = memoryStore();
  store.data[key] = JSON.stringify(claimed());
  const reports = [{ key, report: report() }];
  assert.deepEqual(reportReader(store, reports).read(), { action: 'retry', reason: 'consumed receipt unavailable' });
  assert.deepEqual(store.receipts, {});
  assert.deepEqual(store.writes, []);

  const filedStore = memoryStore();
  await fileClaimed(filedStore);
  const before = JSON.parse(filedStore.receipts[key]);
  assert.equal(reportReader(filedStore, reports).read().action, 'apply');
  assert.deepEqual(Object.keys(filedStore.receipts), [key]);
  assert.deepEqual(JSON.parse(filedStore.receipts[key]), { ...before, session: key, ack: 'done' });
  assert.deepEqual(filedStore.writes, [['receipt', key], ['order', key], ['ack', key]]);
});

test('null observation: applyAck keeps the report when either observation bundle is missing or unreadable', () => {
  for (const missing of unreadableBundles) {
    assert.deepEqual(applyAck(claimed(), missing, ackFacts()), { action: 'retry', reason: 'report unreadable' });
    assert.deepEqual(applyAck(claimed(), report(), missing), { action: 'retry', reason: 'acknowledgement observation unreadable' });
  }
});

const publication = scenario.publication;
const complete = {
  ...broken, reason: 'completed failing check', state: 'open', findings: [], files: [],
  cluster_effect_wait: null, checks: { ...broken.checks, stale: [] }, retry: { ...broken.retry, history: [] },
};
const inventoryOf = records => records.map(({ pr, head }) => ({ pr, head }));
const prepare = (overrides = {}) => preparePlanPublication({
  records: [complete], inventory: inventoryOf([complete]), orderData: {}, previous: null,
  generation: 2, startedAt: publication.older, ...overrides,
});

test('null observation: preparePlanPublication waits when the observation bundle is missing or unreadable', () => {
  for (const missing of unreadableBundles) {
    assert.deepEqual(preparePlanPublication(missing), { action: 'wait', reason: 'publication observation unreadable' });
  }
});

test('plan quality: size fallback fits its cap with a huge source_updated or keeps the prior value', () => {
  const records = Array.from({ length: 350 }, (_, i) => ({
    ...complete, pr: i + 1, reason: 'é'.repeat(300),
  }));
  const input = { records, inventory: inventoryOf(records), sourceUpdated: 'x'.repeat(publication.oversized_source_bytes) };
  const { action, value } = prepare({ ...input, cap: publication.cap });
  assert.equal(action, 'write');
  assert.ok(Buffer.byteLength(value, 'utf8') <= publication.cap);
  assert.deepEqual(JSON.parse(value), { generation: 2, started_at: publication.older, status: 'oversize' });
  assert.deepEqual(prepare({ ...input, cap: 1 }), { action: 'keep', reason: 'plan exceeds cap' });
});

test('plan quality: partial and truncated arrays keep a good previous plan', () => {
  const prior = prepare({ generation: 1, startedAt: publication.prior });
  assert.equal(prior.action, 'write');
  const previous = Object.freeze({ version: '1', value: prior.value });
  const both = [complete, { ...complete, pr: complete.pr + 1 }];
  const inventory = inventoryOf(both);
  for (const [records, expected] of [
    [scenario.partial_records, inventoryOf([complete])],
    [both.slice(0, 1), inventory],
    [[complete, complete], inventory],
    [[{ ...complete, files: ['<file list truncated>'] }], inventoryOf([complete])],
    [[], undefined],
  ]) {
    assert.deepEqual(prepare({ records, inventory: expected, previous }),
      { action: 'keep', reason: 'incomplete records snapshot' });
  }
  assert.equal(prepare({ records: both, inventory, previous }).expectedVersion, '1');
});

test('MEDIUM c: losing findings or a head mismatch keeps the prior held plan', () => {
  const held = { ...complete, findings: ['LANE-B-OWNER/hold: keep held'] };
  const prior = prepare({ records: [held], generation: 1, startedAt: publication.prior });
  assert.equal(JSON.parse(prior.value).entries[0].action, 'track');
  const previous = Object.freeze({ version: 1, value: prior.value });
  for (const field of Object.keys(held)) {
    const partial = { ...held };
    delete partial[field];
    assert.deepEqual(prepare({ records: [partial], previous }),
      { action: 'keep', reason: 'incomplete records snapshot' }, field);
  }
  assert.deepEqual(prepare({ records: [{ ...held, head: scenario.next_head }], previous }),
    { action: 'keep', reason: 'incomplete records snapshot' });
  assert.equal(JSON.parse(previous.value).entries[0].action, 'track');
});

test('MEDIUM d: a skewed earlier run cannot overwrite a later generation after an early or late read', () => {
  const prior = prepare({ generation: 1, startedAt: publication.prior });
  let saved = { version: 1, value: prior.value };
  const oldWrite = prepare({ previous: saved, generation: 2, startedAt: publication.skewed_older });
  const newWrite = prepare({ previous: saved, generation: 3, startedAt: publication.newer });
  function compareAndSet(proposal) {
    if (proposal.action !== 'write' || proposal.expectedVersion !== saved.version) return false;
    saved = { version: saved.version + 1, value: proposal.value };
    return true;
  }
  assert.ok(publication.older < publication.newer && publication.skewed_older > publication.newer);
  assert.equal(oldWrite.action, 'write');
  assert.equal(compareAndSet(newWrite), true);
  assert.equal(compareAndSet(oldWrite), false);
  assert.deepEqual(prepare({ previous: saved, generation: 2, startedAt: publication.skewed_older }),
    { action: 'keep', reason: 'previous plan generation is as recent or newer' });
  assert.equal(JSON.parse(saved.value).generation, 3);
  assert.equal(JSON.parse(saved.value).started_at, publication.newer);
});

test('LOW f: malformed record values including a non-callable toString keep the plan without throwing', () => {
  const prior = prepare({ generation: 1, startedAt: publication.prior });
  const previous = Object.freeze({ version: 1, value: prior.value });
  const object = { toString: '‹large string›'.repeat(20_000) };
  for (const malformed of [{ reason: object }, { class: object }, { state: object }, { head: object },
    { findings: [object] }, { checks: { ...complete.checks, stale: [object] } },
    { cluster_effect_wait: { waits_for: object } }, { retry: { ...complete.retry, why: object } }]) {
    assert.deepEqual(prepare({ records: [{ ...complete, ...malformed }], previous }),
      { action: 'keep', reason: 'incomplete records snapshot' });
  }
});

test('LOW g: the gate links OP606 and OP610 and calls for watcher claim and prune evidence', () => {
  const note = readFileSync(new URL('../../.agents/reference/upgrade-order-filing-and-runner.md', import.meta.url), 'utf8');
  const gates = note.split('## Remaining gates to a first real order')[1];
  assert.match(gates, /\[OP606\]\(https:\/\/work\.haynesnetwork\.com\/projects\/haynes-engineering\/work_packages\/606\)/);
  assert.match(gates, /\[OP610\]\(https:\/\/work\.haynesnetwork\.com\/projects\/haynes-engineering\/work_packages\/610\)/);
  assert.match(gates, /existing `dev-env-ops` watcher cannot claim or prune a headed key/);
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
