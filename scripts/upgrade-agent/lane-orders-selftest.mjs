#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fenceOrder, planOrders } from '../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/lane-orders.mjs';

const snapshot = JSON.parse(readFileSync(new URL('./fixtures/lane-order-records-20261207.json', import.meta.url), 'utf8'));
const NOW = Date.parse(snapshot.at);
const TICK_MS = 15 * 60e3;
const LATER = NOW + TICK_MS;
const checks = { pending: [], missing: [], failing: ['Build and Push ControlFoley Image / validate (FAILURE)'] };
const broken = {
  ...snapshot.records.find(r => r.pr === 4757), class: 'check-failing-after-retry', checks,
  reason: 'ControlFoley validation failed again after the Renovate retry', retry: { state: 'failed-again' },
};
const key = `wo-4757-${broken.head}`;
const newHead = 'b'.repeat(40);
const newKey = `wo-4757-${newHead}`;
const updated = { ...broken, head: newHead };
const order = (status, id = key) => ({ [id]: JSON.stringify({ status, updated: snapshot.at }) });
const plan = (record = broken, orders = {}, prev = null, now = NOW) => planOrders([record], orders, prev, now);
const entry = (...args) => plan(...args).entries[0];

test('BROKEN PR GETS AN AGENT', () => {
  const { entries, table } = plan();
  assert.deepEqual(entries, [{
    pr: 4757, head: broken.head, lane: 'BLOCKED', class: 'check-failing-after-retry', order_class: 'fix-check',
    action: 'file', order_key: key, reason: broken.reason, first_seen: snapshot.at, planned_at: snapshot.at,
    intent: 'new', attempts: 0,
    not_before: null, expires_at: '2026-12-14T10:45:08.137Z', supersedes: null,
  }]);
  assert.match(table, /#4757.*file.*fix-check/);
  assert.equal(entry({ ...broken, class: 'check-failing', retry: { state: 'budget-used' } }).action, 'file');
});

test('Three empty-store ticks keep one key and planned_at with new, standing, standing intent', () => {
  const first = plan();
  const second = plan(broken, {}, first, LATER);
  const third = plan(broken, {}, second, LATER + TICK_MS);
  for (const [preview, intent] of [[first, 'new'], [second, 'standing'], [third, 'standing']]) {
    assert.equal(preview.entries.length, 1);
    const e = preview.entries[0];
    assert.deepEqual([e.action, e.order_key, e.planned_at, e.intent, e.attempts], ['file', key, snapshot.at, intent, 0]);
  }
});

test('Three eligible previews through the filing fence write only once to the fake store', () => {
  const store = {};
  let preview = null;
  const writes = [];
  for (const now of [NOW, LATER, LATER + TICK_MS]) {
    // Preview publication and filing can observe different snapshots of the store.
    preview = plan(broken, {}, preview, now);
    const result = fenceOrder(preview.entries[0], Object.freeze({ ...store }), []);
    if (result.write) {
      const { key: id, value } = result.write;
      store[id] = value;
      writes.push(id);
    } else {
      assert.equal(result.skip, 'order key already exists');
    }
  }
  assert.deepEqual(writes, [key]);
  assert.deepEqual(JSON.parse(store[key]), {
    pr: '4757', head: broken.head, class: 'fix-check', reason: broken.reason, status: 'pending',
  });
});

test('A durable receipt blocks a second write after 40 ticks, terminal order removal and preview loss', () => {
  let preview = null;
  for (let tick = 0; tick < 40; tick++) {
    preview = plan(broken, {}, preview, NOW + tick * TICK_MS);
  }
  const first = preview.entries[0];
  const receipts = new Set();
  const { write } = fenceOrder(first, {}, receipts);
  assert.equal(write.key, key);
  receipts.add(write.key);
  const store = { [write.key]: write.value };
  store[key] = JSON.stringify({ ...JSON.parse(store[key]), status: 'done' });
  assert.ok(fenceOrder(first, store, receipts).skip);

  delete store[key];
  const rebuilt = entry(broken, store, null, NOW + 40 * TICK_MS);
  assert.equal(rebuilt.action, 'file');
  for (const e of [rebuilt, first]) {
    assert.ok(fenceOrder(e, store, receipts).skip);
    assert.ok(fenceOrder(e, store, [key]).skip);
  }
});

test('Null and malformed receipt snapshots yield zero writes', () => {
  for (const receipts of [null, undefined, {}, key, [key, 5], Array(1), new Set([5])]) {
    assert.deepEqual(fenceOrder(entry(), {}, receipts), { skip: 'receipts unreadable' });
  }
});

test('Lost preview with pending, claimed, done or failed order defers, defers, tracks, tracks without writes', () => {
  assertLostPreviewFenced(null);
});

test('Unreadable preview with pending, claimed, done or failed order defers, defers, tracks, tracks without writes', () => {
  assertLostPreviewFenced({ entries: 123 });
});

function assertLostPreviewFenced(previous) {
  const first = plan().entries[0];
  const { write } = fenceOrder(first, {}, []);
  assert.equal(write.key, key);
  const filed = JSON.parse(write.value);
  for (const [status, action] of [['pending', 'defer'], ['claimed', 'defer'], ['done', 'track'], ['failed', 'track']]) {
    const store = { [write.key]: JSON.stringify({ ...filed, status }) };
    const e = entry(broken, store, previous, LATER);
    assert.deepEqual([e.action, e.order_key, e.attempts], [action, key, 1]);
    assert.ok(fenceOrder(e, store, []).skip);
    assert.ok(fenceOrder(first, store, []).skip);
  }
}

test('Lost preview without an order restores a new file intent and permits only one write', () => {
  const first = entry();
  assert.ok(fenceOrder(first, {}, []).write); // The caller did not write before losing the preview.
  const second = plan(broken, {}, null, LATER);
  const e = second.entries[0];
  assert.deepEqual([e.action, e.order_key, e.intent, e.planned_at], ['file', key, 'new', new Date(LATER).toISOString()]);
  const { write } = fenceOrder(e, {}, []);
  assert.equal(write.key, key);
  const store = { [write.key]: write.value };
  const third = entry(broken, store, second, LATER + TICK_MS);
  assert.deepEqual([third.action, third.intent, third.planned_at], ['defer', 'standing', e.planned_at]);
  assert.ok(fenceOrder(third, store, []).skip);
  assert.ok(fenceOrder(e, store, []).skip);
});

test('Two records for one PR in a tick produce one entry for the last record', () => {
  const { entries } = planOrders([broken, updated], {}, null, NOW);
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].order_key, entries[0].action], [newKey, 'file']);
});

test('Two successive head changes both defer while the first order is claimed and neither can write', () => {
  const first = plan();
  const { write } = fenceOrder(first.entries[0], {}, []);
  const store = { [write.key]: JSON.stringify({ ...JSON.parse(write.value), status: 'claimed' }) };
  let previous = first;
  const thirdHead = 'c'.repeat(40);
  for (const [head, now] of [[newHead, LATER], [thirdHead, LATER + TICK_MS]]) {
    const record = { ...broken, head };
    const preview = plan(record, store, previous, now);
    const e = preview.entries.find(e => e.head === head);
    assert.equal(e.action, 'defer');
    assert.match(e.reason, /claimed/);
    assert.ok(fenceOrder(e, store, []).skip);
    assert.ok(fenceOrder(entry(record), store, []).skip);
    previous = preview;
  }
});

test('Pending and claimed orders and active preview entries defer', () => {
  const first = plan();
  const pending = plan(broken, order('pending'), first, LATER);
  const claimed = plan(broken, order('claimed'), pending, LATER);
  for (const [status, preview] of [['pending', pending], ['claimed', claimed]]) {
    assert.equal(preview.entries.length, 1);
    assert.equal(preview.entries[0].order_key, key);
    assert.equal(preview.entries[0].action, 'defer');
    assert.equal(preview.entries[0].attempts, 1);
    assert.equal(preview.entries[0].first_seen, snapshot.at);
    assert.match(preview.entries[0].reason, new RegExp(status));
  }
  const planned = { entries: [{ ...first.entries[0], status: 'pending' }] };
  const deferred = plan(updated, {}, planned);
  assert.equal(deferred.entries[0].action, 'defer');
  assert.match(deferred.entries[0].reason, /plan entry .* pending/);
  assert.equal(entry(updated, {}, deferred).action, 'defer');
});

test('New head: defer while the old head is claimed, expire the old key and file the new key after release', () => {
  const claimed = plan(updated, order('claimed'), plan(), LATER);
  assert.equal(claimed.entries.find(e => e.order_key === newKey).action, 'defer');
  assert.equal(claimed.entries.some(e => e.action === 'file'), false);
  for (const status of ['done', 'failed']) {
    const released = plan(updated, order(status), claimed, LATER);
    const current = released.entries.find(e => e.order_key === newKey);
    assert.deepEqual([current.action, current.supersedes, current.attempts], ['file', key, 0]);
    assert.equal(released.entries.find(e => e.order_key === key).action, 'expire');
    assert.equal(released.entries.filter(e => e.action === 'file').length, 1);
    const back = plan(broken, {}, released, LATER);
    assert.equal(back.entries.find(e => e.order_key === key).action, 'track');
    assert.equal(back.entries.find(e => e.order_key === key).supersedes, null);
  }
  const withoutPrevious = plan(updated, order('done'), null, LATER);
  assert.equal(withoutPrevious.entries.find(e => e.order_key === key).action, 'expire');
  assert.equal(withoutPrevious.entries.find(e => e.order_key === newKey).supersedes, key);
});

test('Legacy wo-4757 pending or claimed defers every head', () => {
  for (const status of ['pending', 'claimed']) {
    const store = order(status, 'wo-4757');
    const e = entry(updated, store);
    assert.deepEqual([e.action, e.attempts, e.reason], ['defer', 0, `work order wo-4757 is ${status}`]);
    assert.ok(fenceOrder(entry(updated), store, []).skip);
  }
  assert.equal(entry(broken, order('done', 'wo-4757')).action, 'file');
  assert.equal(entry(broken, order('claimed', 'wo-6000')).action, 'file');
});

for (const status of ['pending', 'claimed']) {
  test(`An active ${status} order under another PR's key defers and fences its payload PR`, () => {
    const store = { 'wo-9999': JSON.stringify({ pr: '4757', status }) };
    assert.deepEqual([entry(broken, store).action, fenceOrder(entry(), store, []).skip], ['defer', `order wo-9999 is ${status}`]);
  });
}

test('Conflicting headed order and payload identities defer and fence both PRs', () => {
  const other = { ...broken, pr: 9999 };
  const store = { [key]: JSON.stringify({ pr: '9999', status: 'claimed' }) };
  const { entries } = planOrders([broken, other], store, null, NOW);
  assert.deepEqual(entries.map(e => [e.pr, e.action]), [[4757, 'defer'], [9999, 'defer']]);
  for (const r of [broken, other]) {
    assert.match(fenceOrder(entry(r), store, []).skip ?? '', /order key already exists|wo-4757/);
  }
});

test('Filing fence skips a PR order under another key, an unreadable store, and an unreadable exact key', () => {
  const e = entry();
  assert.ok(fenceOrder(e, { 'esc-fake': JSON.stringify({ pr: '4757', status: 'claimed' }) }, []).skip);
  assert.ok(fenceOrder(e, null, []).skip);
  assert.ok(fenceOrder(e, { [key]: '{' }, []).skip);
  assert.ok(fenceOrder(e, order('done', 'wo-4757'), []).write);
  assert.ok(fenceOrder(e, order('claimed', 'wo-6000'), []).write);
});

function assertCheckWait(record, reason) {
  for (const [store, attempts] of [[{}, 0], [order('done'), 1]]) {
    const e = entry(record, store);
    assert.deepEqual([e.action, e.attempts], ['defer', attempts]);
    assert.match(e.reason, reason);
    assert.equal(e.not_before, new Date(LATER).toISOString());
  }
}

test('Pending expected check defers even with a done order for the same head', () => {
  assertCheckWait({ ...broken, checks: { ...checks, pending: ['Flux Local'] } }, /checks pending: Flux Local/);
});

test('Missing expected check defers even with a done order for the same head', () => {
  assertCheckWait({ ...broken, checks: { ...checks, missing: ['Flux Local'] } }, /checks missing: Flux Local/);
});

test('Stale expected check defers even with a done order for the same head', () => {
  assertCheckWait({ ...broken, checks: { ...checks, stale: ['Flux Local'] } }, /stale checks: Flux Local/);
});

test('BLOCKED/checks-incomplete defers even with a done order for the same head', () => {
  assertCheckWait({ ...broken, class: 'checks-incomplete' }, /checks missing: expected check results/);
});

test('A pin wait, an unreadable fact, and an available retry defer', () => {
  const cases = [
    [{ ...broken, cluster_effect_wait: { waits_for: 'Renovate image digest' } }, {}, /waiting for pin: Renovate image digest/],
    [{ ...broken, class: 'facts-incomplete', checks: {} }, {}, /unreadable: PR facts/],
    [{ ...broken, checks: null }, {}, /unreadable: expected checks/],
    [broken, null, /unreadable: upgrade-work-orders/],
    [broken, { 'wo-4757': '{' }, /unreadable: work order wo-4757/],
    [{ ...broken, retry: { state: 'eligible' } }, {}, /waiting for Renovate retry/],
  ];
  for (const [r, orders, reason] of cases) {
    const e = entry(r, orders);
    assert.equal(e.action, 'defer');
    assert.match(e.reason, reason);
    assert.equal(e.not_before, new Date(LATER).toISOString());
  }
  const unreadable = { ...broken, class: 'facts-incomplete', head: undefined };
  assert.deepEqual([entry(unreadable).head, entry(unreadable).order_key], [null, null]);
  const before = plan();
  assert.equal(entry(unreadable, {}, before).order_key, key);
  assert.equal(entry(unreadable, {}, before).action, 'defer');
});

test('V2 coordinator, shepherd ramp and Renovate or vet holds track their owner or hold', () => {
  const cases = [
    ['EXCLUDED', 'v2-coordinator', [], /v2 coordinator/],
    ['EXCLUDED', 'shepherd-ramp', [], /owned by the shepherd/],
    ['EXCLUDED', 'workflow-file', ['EXCLUDED/shepherd-ramp: the shepherd owns it'], /owned by the shepherd/],
    ['LANE-B-OWNER', 'hold', ['LANE-B-OWNER/hold: Node LTS pin'], /holds\.json5.*Node LTS pin/],
    ['LANE-B-OWNER', 'vet-hold', ['LANE-B-OWNER/vet-hold: current-head HOLD'], /Hold \(vet\).*current-head HOLD/],
    ['EXCLUDED', 'workflow-file', ['LANE-B-OWNER/hold: Node LTS pin'], /holds\.json5.*Node LTS pin/],
  ];
  for (const [lane, cls, findings, reason] of cases) {
    const e = entry({ ...broken, lane, class: cls, findings });
    assert.equal(e.action, 'track');
    assert.match(e.reason, reason);
  }
});

test('Retry bound tracks after one observed filing, and closed, merged and timed-out entries expire', () => {
  const seen = plan(broken, order('failed'), plan(), LATER);
  assert.deepEqual([seen.entries[0].action, seen.entries[0].reason, seen.entries[0].attempts], ['track', 'gave up after 1 attempts', 1]);
  assert.deepEqual(plan(broken, {}, seen, LATER), seen); // Order retention cannot reset this head's budget.
  const expired = entry(broken, {}, seen, Date.parse(seen.entries[0].expires_at));
  assert.deepEqual([expired.action, expired.reason], ['expire', 'preview expired']);
  const afterExpiry = plan(updated, {}, { entries: [expired] }, Date.parse(expired.expires_at));
  assert.equal(afterExpiry.entries.find(e => e.order_key === newKey).supersedes, key);
  for (const state of ['closed', 'MERGED']) assert.equal(entry({ ...broken, state }, {}, seen, LATER).action, 'expire');
  assert.equal(planOrders([], {}, seen, LATER).entries[0].action, 'expire');
});

for (const status of ['done', 'failed']) {
  test(`A ${status} headed order expires from its own update time and stays retired`, () => {
    const store = { [key]: JSON.stringify({ status, updated: snapshot.at }) };
    const boundary = NOW + 7 * 86400e3;
    for (const records of [[], [{ ...broken, state: 'closed' }], [{ ...broken, state: 'merged' }], [updated]]) {
      const rows = (previous, now) => planOrders(records, store, previous, now);
      const first = rows(null, NOW);
      const atBoundary = rows(first, boundary);
      for (const previous of [first, atBoundary, null]) {
        for (const now of [boundary, boundary + TICK_MS]) {
          assert.equal(rows(previous, now).entries.some(e => e.order_key === key), false);
        }
      }
      for (const previous of [first, null]) {
        const before = rows(previous, boundary - 1).entries.filter(e => e.order_key === key);
        assert.deepEqual(before.map(e => [e.action, e.expires_at]), [['expire', new Date(boundary).toISOString()]]);
      }
    }
  });
}

test('Lane A records produce no entry and preserve the attempt receipt if the head returns', () => {
  const laneA = { ...broken, lane: 'LANE-A', class: 'cluster-change' };
  assert.deepEqual(plan(laneA).entries, []);
  const a = plan(laneA, order('done'), plan());
  assert.deepEqual(a.entries, []);
  assert.equal(entry(broken, {}, a).action, 'track');
  const moved = plan({ ...laneA, head: newHead }, {}, a);
  assert.deepEqual(moved.entries, []);
  assert.equal(moved.retained.find(e => e.order_key === key).action, 'expire');
});

test('Every lane B and excluded class maps to its order class or tracked owner; unknown classes track', () => {
  const runAt = Date.parse('2026-12-07T13:25:00Z');
  const agents = ['non-renovate-commit', 'draft', 'package-unknown', 'rule-agent', 'rule-unsatisfied',
    'rule-not-evaluated', 'vet-declined', 'no-pr-validation'];
  for (const cls of agents) assert.equal(entry({ ...broken, lane: 'LANE-B-AGENT', class: cls }).order_class, 'agent-session');
  for (const cls of ['major', 'prerelease', 'hold', 'rule-owner', 'vet-hold', 'v1-restart']) {
    const e = entry({ ...broken, lane: 'LANE-B-OWNER', class: cls });
    assert.deepEqual([e.action, e.order_class], ['track', cls === 'v1-restart' ? 'v1-window' : 'owner-window']);
    assert.match(e.reason, /Tom, by approval/);
  }
  for (const cls of ['merger-own-path', 'workflow-file', 'renovate-config']) {
    const record = { ...broken, lane: 'EXCLUDED', class: cls };
    const night = entry(record);
    const day = entry(record, {}, null, runAt);
    assert.deepEqual([night.action, night.order_class, night.not_before], ['defer', 'agent-session', '2026-12-07T12:00:00.000Z']);
    assert.deepEqual([day.action, day.order_class], ['file', 'agent-session']);
    assert.match(day.reason, /daytime upgrade agent/);
  }
  const nonRenovate = entry({ ...broken, lane: 'EXCLUDED', class: 'not-renovate' });
  assert.equal(nonRenovate.action, 'track');
  assert.match(nonRenovate.reason, /unsupported/);
  for (const lane of ['LANE-B-AGENT', 'LANE-B-OWNER', 'EXCLUDED', 'BLOCKED']) {
    const unknown = entry({ ...broken, lane, class: 'made-up' });
    assert.deepEqual([unknown.action, unknown.reason, unknown.order_class], ['track', 'unknown class', null]);
  }
});

test('Daytime deferral calculates 07:00 New York across both DST changes', () => {
  const r = { ...broken, lane: 'EXCLUDED', class: 'workflow-file' };
  const e = at => entry(r, {}, null, Date.parse(at));
  assert.equal(e('2026-03-08T03:00:00Z').not_before, '2026-03-08T11:00:00.000Z');
  assert.equal(e('2026-11-01T02:00:00Z').not_before, '2026-11-01T12:00:00.000Z');
  assert.equal(e('2026-12-07T12:00:00Z').action, 'file');
  assert.equal(e('2026-12-08T03:00:00Z').action, 'defer');
});

test('2026-12-07 10:45Z live records: 40 entries, zero for the 15 lane A PRs', t => {
  const a = snapshot.records.filter(r => r.lane === 'LANE-A');
  const { entries } = planOrders(snapshot.records, snapshot.orders, null, NOW);
  assert.equal(a.length, 15);
  assert.equal(entries.length, 40);
  assert.equal(entries.some(e => a.some(r => r.pr === e.pr)), false);
  assert.equal(new Set(entries.map(e => e.pr)).size, 40);
  assert.equal(entries.every(e => e.head.length === 40 && e.order_key === `wo-${e.pr}-${e.head}`), true);
  assert.equal(entries.some(e => e.reason === 'unknown class'), false);
  const counts = Object.fromEntries(['file', 'defer', 'track', 'expire'].map(action => [action, entries.filter(e => e.action === action).length]));
  assert.deepEqual(counts, { file: 5, defer: 18, track: 17, expire: 0 });
  t.diagnostic(JSON.stringify(counts));
});

function withFakeTick(workOrderData, runTest) {
  const dir = mkdtempSync(join(tmpdir(), 'lane-orders-'));
  const fake = fileURLToPath(new URL('./test-fake-cluster.mjs', import.meta.url));
  const clock = fileURLToPath(new URL('./test-fake-clock.mjs', import.meta.url));
  const tick = fileURLToPath(new URL('../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/run-night.mjs', import.meta.url));
  const state = join(dir, 'state.json');
  const stateKey = 'upgrade-agent/upgrade-lane-state';
  const ordersKey = 'upgrade-agent/upgrade-work-orders';
  const cm = (name, data) => ({ kind: 'ConfigMap', metadata: { name, namespace: 'upgrade-agent', resourceVersion: '1' }, data });
  const workOrders = cm('upgrade-work-orders', workOrderData);
  const author = { login: 'app/renovate' };
  const prView = {
    number: broken.pr, author, title: 'Update example', headRefName: 'renovate/example', headRefOid: broken.head,
    isDraft: true, files: [{ path: 'docs/requirements.txt' }], changedFiles: 1,
    commits: [{ oid: broken.head, authors: [{ login: 'renovate[bot]' }], committedDate: snapshot.at },
      { oid: newHead, authors: [{ login: 'renovate[bot]' }] }],
    body: '| Package | Type | Update | Change |\n| --- | --- | --- | --- |\n| example | package | patch | `1.0.0` → `1.0.1` |',
    statusCheckRollup: [['Diff Scope', 'Diff Scope - Success'], ['Flux Local', 'Flux Local - Success']].map(([workflowName, name]) => ({
      __typename: 'CheckRun', workflowName, name, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: snapshot.at,
    })),
  };
  const seed = (preview) => writeFileSync(state, JSON.stringify({ rv: 1, configmaps: {
    [stateKey]: cm('upgrade-lane-state', preview === undefined ? {} : { orders_preview: preview }), [ordersKey]: workOrders,
  } }));
  try {
    writeFileSync(join(dir, 'gh'), `#!${process.execPath}\nconst a = process.argv.slice(2);\n`
      + `if (a[0] === 'api' && a[1]?.endsWith('/contents/.renovate/holds.json5?ref=main')) console.log(JSON.stringify({content: 'e30='}));\n`
      + `else if (a[0] === 'pr' && a[1] === 'list') {
  if (process.env.FAKE_PR_LIST_FAIL) { console.error('injected PR list failure'); process.exit(1); }
  console.log(JSON.stringify(process.env.FAKE_OPEN_PR ? ${JSON.stringify([{ number: broken.pr, author }])} : []));
} else if (a[0] === 'pr' && a[1] === 'view' && a[2] === '${broken.pr}') {
  console.log(JSON.stringify(${JSON.stringify(prView)}));
} else if (a[0] === 'api' && a.some(arg => arg.includes('/issues/${broken.pr}/comments?'))) console.log('[]');
else process.exit(1);
`, { mode: 0o755 });
    writeFileSync(join(dir, 'kubectl'), `#!${process.execPath}\nconst a = process.argv.slice(2);\n`
      + `const fs = require('node:fs');
const stateFile = process.env.FAKE_KUBE_STATE;
if (a[0] === 'get' && a[1] === 'configmaps' && !a.includes('--field-selector')) {
  console.log(JSON.stringify({items: Object.values(JSON.parse(fs.readFileSync(stateFile)).configmaps)}));
} else if (a[0] === 'apply' && a.includes('--field-manager=upgrade-night')) {
  const input = fs.readFileSync(0, 'utf8');
  const body = JSON.parse(input);
  // The shared fake merges fields. Model pruning for the preview key owned by this manager.
  if (body.metadata.name === 'upgrade-lane-state' && !Object.hasOwn(body.data, 'orders_preview')) {
    const st = JSON.parse(fs.readFileSync(stateFile));
    delete st.configmaps[${JSON.stringify(stateKey)}]?.data?.orders_preview;
    fs.writeFileSync(stateFile, JSON.stringify(st));
  }
  const { status } = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(fake)}, 'kubectl', ...a], {
    input, stdio: ['pipe', 'inherit', 'inherit'],
  });
  process.exit(status ?? 1);
} else { process.argv.splice(1, 1, ${JSON.stringify(fake)}, 'kubectl'); import(${JSON.stringify(fake)}); }
`, { mode: 0o755 });
    const run = ({ mode = 'dryrun', now = LATER, openPr = false, fail = false, unreadable = false } = {}) => {
      const res = spawnSync(process.execPath, ['--import', clock, tick, '--write-state'], {
        encoding: 'utf8', timeout: 20e3, env: {
          PATH: dir, FAKE_NOW: new Date(now).toISOString(), FAKE_KUBE_STATE: state,
          GH_TOKEN_FILE: join(dir, 'none'), GH_TOKEN_PERMISSIONS_FILE: join(dir, 'none'), UPGRADE_NIGHT_MODE: mode,
          FAKE_OPEN_PR: openPr ? '1' : '', FAKE_PR_LIST_FAIL: fail ? '1' : '',
          FAKE_KUBE_UNREADABLE: unreadable ? '1' : '',
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const stored = JSON.parse(readFileSync(state, 'utf8')).configmaps;
      assert.deepEqual(stored[ordersKey], workOrders);
      assert.equal(stored[stateKey].data.mode, mode);
      return stored[stateKey].data;
    };
    runTest(seed, run);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('The tick publishes the preview in both modes and rebuilds unreadable preview data from orders', () => {
  withFakeTick(order('claimed'), (seed, run) => {
    for (const mode of ['dryrun', 'live']) {
      seed(JSON.stringify(plan()));
      const data = run({ mode });
      assert.equal(data.records, '[]');
      const preview = JSON.parse(data.orders_preview);
      assert.deepEqual(preview.entries.map(({ action, first_seen, order_key }) => [action, first_seen, order_key]), [['expire', snapshot.at, key]]);
    }
    for (const unreadable of ['{', JSON.stringify({ entries: 123 })]) {
      seed(unreadable);
      const data = run({ openPr: true });
      const [e] = JSON.parse(data.orders_preview).entries;
      assert.deepEqual([e.action, e.order_key, e.attempts], ['defer', key, 1]);
      assert.match(e.reason, /claimed/);
    }
  });
});

test('Good tick, failed tick, good tick preserves planned_at and first_seen through the error apply', () => {
  withFakeTick({}, (seed, run) => {
    seed();
    const first = run({ now: NOW, openPr: true });
    const [file] = JSON.parse(first.orders_preview).entries;
    assert.deepEqual([file.action, file.intent, file.planned_at, file.first_seen], ['file', 'new', snapshot.at, snapshot.at]);
    const failed = run({ now: LATER, fail: true });
    assert.match(failed.error, /injected PR list failure/);
    assert.equal(failed.orders_preview, first.orders_preview);
    const recovered = run({ now: LATER + TICK_MS, openPr: true });
    const [standing] = JSON.parse(recovered.orders_preview).entries;
    assert.deepEqual([standing.action, standing.intent, standing.planned_at, standing.first_seen], ['file', 'standing', file.planned_at, file.first_seen]);
  });
});

test('A failed tick writes its failure record and retires an unreadable or oversized preview', () => {
  withFakeTick({}, (seed, run) => {
    for (const [preview, unreadable] of [[JSON.stringify(plan()), true], [' '.repeat(768 * 1024), false]]) {
      seed(preview);
      const data = run({ fail: true, unreadable });
      assert.match(data.error, /injected PR list failure/);
      assert.equal(Object.hasOwn(data, 'orders_preview'), false);
    }
  });
});

test('The tick reports an oversized order preview without failing the tick', () => {
  withFakeTick({}, (seed, run) => {
    const previous = plan();
    previous.entries[0].first_seen = ' '.repeat(768 * 1024);
    seed(JSON.stringify(previous));
    const data = run({ openPr: true });
    assert.deepEqual(JSON.parse(data.orders_preview), { error: 'dropped: size' });
  });
});
