#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planOrders } from '../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/lane-orders.mjs';

const snapshot = JSON.parse(readFileSync(new URL('./fixtures/lane-order-records-20261207.json', import.meta.url), 'utf8'));
const NOW = Date.parse(snapshot.at);
const LATER = NOW + 15 * 60e3;
const checks = { pending: [], missing: [], failing: ['Build and Push ControlFoley Image / validate (FAILURE)'] };
const broken = {
  ...snapshot.records.find(r => r.pr === 4757), class: 'check-failing-after-retry', checks,
  reason: 'ControlFoley validation failed again after the Renovate retry', retry: { state: 'failed-again' },
};
const key = `wo-4757-${broken.head}`;
const newHead = 'b'.repeat(40);
const newKey = `wo-4757-${newHead}`;
const updated = { ...broken, head: newHead };
const order = (status, id = key) => ({ [id]: JSON.stringify({ status }) });
const plan = (record = broken, orders = {}, prev = null, now = NOW) => planOrders([record], orders, prev, now);
const entry = (...args) => plan(...args).entries[0];

test('BROKEN PR GETS AN AGENT', () => {
  const { entries, table } = plan();
  assert.deepEqual(entries, [{
    pr: 4757, head: broken.head, lane: 'BLOCKED', class: 'check-failing-after-retry', order_class: 'fix-check',
    action: 'file', order_key: key, reason: broken.reason, first_seen: snapshot.at, attempts: 0,
    not_before: null, expires_at: '2026-12-14T10:45:08.137Z', supersedes: null,
  }]);
  assert.match(table, /#4757.*file.*fix-check/);
  assert.equal(entry({ ...broken, class: 'check-failing', retry: { state: 'budget-used' } }).action, 'file');
});

test('No duplicate: one stable preview, then the pending and claimed order fence the PR', () => {
  const first = plan();
  assert.deepEqual(plan(broken, {}, first, LATER), first);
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
    const e = entry(updated, order(status, 'wo-4757'));
    assert.deepEqual([e.action, e.attempts, e.reason], ['defer', 0, `work order wo-4757 is ${status}`]);
  }
  assert.equal(entry(broken, order('done', 'wo-4757')).action, 'file');
  assert.equal(entry(broken, order('claimed', 'wo-6000')).action, 'file');
});

test('Checks pending or missing, a pin wait, an unreadable fact, and an available retry defer', () => {
  const cases = [
    [{ ...broken, checks: { ...checks, pending: ['Flux Local'] } }, {}, /checks pending: Flux Local/],
    [{ ...broken, checks: { ...checks, missing: ['Flux Local'] } }, {}, /checks missing: Flux Local/],
    [{ ...broken, checks: { ...checks, stale: ['Flux Local'] } }, {}, /stale checks: Flux Local/],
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
  assert.deepEqual(counts, { file: 5, defer: 15, track: 20, expire: 0 });
  t.diagnostic(JSON.stringify(counts));
});

test('The tick publishes the preview in both modes and survives a planner error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-orders-'));
  const fake = fileURLToPath(new URL('./test-fake-cluster.mjs', import.meta.url));
  const clock = fileURLToPath(new URL('./test-fake-clock.mjs', import.meta.url));
  const tick = fileURLToPath(new URL('../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/run-night.mjs', import.meta.url));
  const state = join(dir, 'state.json');
  const stateKey = 'upgrade-agent/upgrade-lane-state';
  const ordersKey = 'upgrade-agent/upgrade-work-orders';
  const cm = (name, data) => ({ kind: 'ConfigMap', metadata: { name, namespace: 'upgrade-agent', resourceVersion: '1' }, data });
  const workOrders = cm('upgrade-work-orders', order('claimed'));
  try {
    writeFileSync(join(dir, 'gh'), `#!${process.execPath}\nconst a = process.argv.slice(2);\n`
      + `if (a[0] === 'api' && a[1]?.endsWith('/contents/.renovate/holds.json5?ref=main')) console.log(JSON.stringify({content: 'e30='}));\n`
      + `else if (a[0] === 'pr' && a[1] === 'list') console.log('[]');\nelse process.exit(1);\n`, { mode: 0o755 });
    writeFileSync(join(dir, 'kubectl'), `#!${process.execPath}\nconst a = process.argv.slice(2);\n`
      + `if (a[0] === 'get' && a[1] === 'configmaps' && !a.includes('--field-selector')) {\n`
      + `  const fs = require('node:fs'); console.log(JSON.stringify({items: Object.values(JSON.parse(fs.readFileSync(process.env.FAKE_KUBE_STATE)).configmaps)}));\n`
      + `} else { process.argv.splice(1, 1, ${JSON.stringify(fake)}, 'kubectl'); import(${JSON.stringify(fake)}); }\n`, { mode: 0o755 });
    const run = (mode, preview) => {
      writeFileSync(state, JSON.stringify({ rv: 1, configmaps: {
        [stateKey]: cm('upgrade-lane-state', { orders_preview: JSON.stringify(preview) }), [ordersKey]: workOrders,
      } }));
      const res = spawnSync(process.execPath, ['--import', clock, tick, '--write-state'], {
        encoding: 'utf8', timeout: 20e3, env: {
          PATH: dir, FAKE_NOW: new Date(LATER).toISOString(), FAKE_KUBE_STATE: state,
          GH_TOKEN_FILE: join(dir, 'none'), GH_TOKEN_PERMISSIONS_FILE: join(dir, 'none'), UPGRADE_NIGHT_MODE: mode,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const stored = JSON.parse(readFileSync(state, 'utf8')).configmaps;
      assert.deepEqual(stored[ordersKey], workOrders);
      assert.equal(stored[stateKey].data.mode, mode);
      assert.equal(stored[stateKey].data.records, '[]');
      return { preview: JSON.parse(stored[stateKey].data.orders_preview), stderr: res.stderr };
    };
    for (const mode of ['dryrun', 'live']) {
      const ok = run(mode, plan()).preview;
      assert.deepEqual(ok.entries.map(({ action, first_seen, order_key }) => [action, first_seen, order_key]), [['expire', snapshot.at, key]]);
    }
    const failure = run('dryrun', { entries: 123 });
    assert.equal(typeof failure.preview.error, 'string');
    assert.equal(failure.stderr.match(/ERROR upgrade-night dryrun: orders preview:/g)?.length, 1);
    assert.equal(run('dryrun', failure.preview).preview.entries[0].action, 'expire');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
