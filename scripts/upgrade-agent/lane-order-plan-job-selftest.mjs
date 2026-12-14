#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const publisher = new URL('../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources/run-order-plan.mjs', import.meta.url);
const fakeCluster = fileURLToPath(new URL('./test-fake-cluster.mjs', import.meta.url));
const snapshot = JSON.parse(readFileSync(new URL('./fixtures/lane-order-records-20261207.json', import.meta.url), 'utf8'));
const now = Date.parse(snapshot.at) + 55 * 60_000;
const namespace = 'upgrade-agent';
const lane = 'upgrade-lane-state', orders = 'upgrade-work-orders', plan = 'upgrade-order-plan';
const key = name => `${namespace}/${name}`;
const configMap = (name, data) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { namespace, name }, data });
const calls = [
  ['-n', namespace, 'get', 'cm', lane, '-o', 'json'],
  ['-n', namespace, 'get', 'cm', orders, '-o', 'json'],
  ['-n', namespace, 'get', 'cm', plan, '-o', 'json', '--ignore-not-found'],
  ['-n', namespace, 'apply', '--server-side', `--field-manager=${plan}`, '-f', '-'],
];

// Inject faults around the shared fake. Use a file for its stdout so the fake's
// process.exit after writing a large ConfigMap cannot truncate a pipe.
const kubectl = String.raw`
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const [, , verb, , name] = args;
const { TEST_DIR, FAKE_CLUSTER, FAKE_FAULT } = process.env;
const input = verb === 'apply' ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(TEST_DIR + '/calls', JSON.stringify({ args, input, pid: process.pid }) + '\n');
if (FAKE_FAULT === 'read:' + name || (verb === 'apply' && FAKE_FAULT === 'apply')) {
  process.stderr.write('injected kubectl failure\n');
  process.exit(1);
}
if ((verb === 'get' && FAKE_FAULT === 'hang:' + name) || (verb === 'apply' && FAKE_FAULT === 'hang:apply')) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else {
  const path = TEST_DIR + '/stdout';
  const fd = fs.openSync(path, 'w');
  const result = spawnSync(process.execPath, [FAKE_CLUSTER, 'kubectl', ...args], {
    encoding: 'utf8', input, stdio: ['pipe', fd, 'pipe'],
  });
  fs.closeSync(fd);
  if (result.status === 1 && args.includes('--ignore-not-found') &&
      result.stderr === 'Error from server (NotFound): configmaps "' + name + '" not found\n') process.exit(0);
  fs.writeSync(1, fs.readFileSync(path));
  fs.writeSync(2, result.stderr ?? '');
  process.exitCode = result.status ?? 1;
}
`;

function cluster(t) {
  const dir = mkdtempSync(join(tmpdir(), 'order-plan-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, 'kubectl'), `#!${process.execPath}\n${kubectl}`, { mode: 0o700 });
  const statePath = join(dir, 'state.json');
  const logPath = join(dir, 'calls');
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const save = next => writeFileSync(statePath, JSON.stringify(next));
  save({
    rv: 100,
    configmaps: {
      [key(lane)]: configMap(lane, { records: JSON.stringify(snapshot.records), updated: snapshot.at }),
      [key(orders)]: configMap(orders, snapshot.orders),
      [key('upgrade-ledger')]: configMap('upgrade-ledger', { sentinel: 'unchanged' }),
    },
  });
  return {
    set(name, data) {
      const current = state();
      current.configmaps[key(name)] = configMap(name, data);
      save(current);
    },
    run({ fault = '', at = now, deadlineMs, expectedCalls = 4, writes = false, cli = false } = {}) {
      writeFileSync(logPath, '');
      const before = state();
      const options = JSON.stringify({ now: at, deadlineMs });
      const args = cli ? [fileURLToPath(publisher)] : [
        '--input-type=module', '--eval',
        `import { publishOrderPlan } from ${JSON.stringify(publisher.href)}; await publishOrderPlan(${options});`,
      ];
      const result = spawnSync(process.execPath, args, {
        env: { PATH: dir, TEST_DIR: dir, FAKE_CLUSTER: fakeCluster, FAKE_KUBE_STATE: statePath, FAKE_FAULT: fault },
        encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^upgrade-order-plan: [^\n]+\n$/);
      const seen = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      // Only named GETs and at most one server-side apply. No namespace LIST.
      assert.deepEqual(seen.map(call => call.args), calls.slice(0, expectedCalls));
      const applies = seen.filter(call => call.input).map(call => JSON.parse(call.input));
      assert.equal(applies.length, expectedCalls === 4 ? 1 : 0);
      for (const { apiVersion, kind, metadata } of applies) {
        assert.deepEqual({ apiVersion, kind, metadata }, {
          apiVersion: 'v1', kind: 'ConfigMap', metadata: { namespace, name: plan },
        });
      }
      const after = state();
      if (writes) {
        assert.equal(after.rv, before.rv + 1);
        assert.deepEqual(after.configmaps[key(plan)].data, applies[0].data);
        const { [key(plan)]: oldPlan, ...otherBefore } = before.configmaps;
        const { [key(plan)]: savedPlan, ...otherAfter } = after.configmaps;
        assert.deepEqual(otherAfter, otherBefore);
      } else {
        assert.deepEqual(after, before);
      }
      return { log: result.stderr, manifest: applies[0], childPid: seen.at(-1)?.pid };
    },
  };
}

function checkFixture(data) {
  const doc = JSON.parse(data.plan);
  const laneA = new Set(snapshot.records.filter(row => row.lane === 'LANE-A').map(row => row.pr));
  assert.equal(doc.entries.length, 40);
  assert.equal(new Set(doc.entries.map(row => row.pr)).size, 40);
  assert.ok(doc.entries.every(row => !laneA.has(row.pr)));
  assert.equal(data.source_updated, snapshot.at);
  assert.equal(data.table, doc.table);
  assert.equal(data.table.split('\n').length, 41);
  const broken = doc.entries.filter(row => row.pr === 4757);
  assert.equal(broken.length, 1);
  assert.equal(broken[0].order_class, 'fix-check');
  assert.equal(broken[0].action, 'file');
  assert.equal(broken[0].head, '3df01cc82da994a11aa88adb58e0c873681d088f');
  return broken[0];
}

test('the hourly publisher writes only its plan and preserves the second run’s history', t => {
  const c = cluster(t);
  const first = c.run({ writes: true });
  assert.match(first.log, /published 40 rows/);
  const initial = checkFixture(first.manifest.data);
  assert.equal(first.manifest.data.updated, new Date(now).toISOString());
  assert.equal(initial.intent, 'new');
  assert.equal(initial.first_seen, first.manifest.data.updated);
  assert.equal(initial.planned_at, first.manifest.data.updated);

  const at = now + 60 * 60_000;
  const second = c.run({ at, writes: true });
  const standing = checkFixture(second.manifest.data);
  assert.equal(second.manifest.data.updated, new Date(at).toISOString());
  assert.equal(standing.first_seen, initial.first_seen);
  assert.equal(standing.planned_at, initial.planned_at);
  assert.equal(standing.intent, 'standing');
});

test('the CronJob command runs the entry point directly', t => {
  const c = cluster(t);
  assert.match(c.run({ cli: true, writes: true }).log, /published 40 rows/);
});

test('missing or malformed records leave any previous plan intact', t => {
  const c = cluster(t);
  c.run({ writes: true });
  for (const data of [{}, { records: '{' }, { records: '{}' }]) {
    c.set(lane, data);
    const result = c.run({ expectedCalls: 1 });
    assert.match(result.log, /data.records missing or unreadable/);
  }
});

test('a failed lane-state GET cannot publish', t => {
  const c = cluster(t);
  assert.match(c.run({ fault: `read:${lane}`, expectedCalls: 1 }).log, /upgrade-lane-state unreadable/);
});

test('a failed work-orders GET defers filing intent', t => {
  const c = cluster(t);
  const result = c.run({ fault: `read:${orders}`, writes: true });
  assert.match(result.log, /with work orders unreadable/);
  const broken = JSON.parse(result.manifest.data.plan).entries.find(row => row.pr === 4757);
  assert.equal(broken.action, 'defer');
  assert.match(broken.reason, /unreadable: upgrade-work-orders/);
});

test('a failed previous-plan GET leaves the saved history intact', t => {
  const c = cluster(t);
  c.run({ writes: true });
  assert.match(c.run({ fault: `read:${plan}`, expectedCalls: 3 }).log, /upgrade-order-plan unreadable/);
});

test('an unreadable saved plan is neither absence nor the size marker', t => {
  const c = cluster(t);
  for (const data of [{}, { plan: '{' }, { plan: '{"entries":[null],"table":""}' }]) {
    c.set(plan, data);
    assert.match(c.run({ expectedCalls: 3 }).log, /data.plan missing or unreadable/);
  }
});

test('a refused apply leaves the saved plan intact', t => {
  const c = cluster(t);
  c.run({ writes: true });
  assert.match(c.run({ fault: 'apply', at: now + 60_000 }).log, /skipped: kubectl exit 1/);
});

test('a hung kubectl apply is killed on the 20-second budget', t => {
  const c = cluster(t);
  c.run({ writes: true });
  const result = c.run({ fault: 'hang:apply' });
  assert.match(result.log, /timed out after 20000ms/);
  assert.throws(() => process.kill(result.childPid, 0), { code: 'ESRCH' });
});

test('the process deadline exits 0 and kills the active read', async t => {
  const c = cluster(t);
  const result = c.run({ fault: `hang:${lane}`, deadlineMs: 1000, expectedCalls: 1 });
  assert.match(result.log, /process deadline reached after 1000ms/);
  // A child killed at process exit can take a moment to stop or be reaped.
  const stat = `/proc/${result.childPid}/stat`;
  const until = performance.now() + 1000;
  let child;
  do {
    try { child = readFileSync(stat, 'utf8'); } catch (error) {
      assert.equal(error.code, 'ENOENT');
      return;
    }
    if (/\) [ZX] /.test(child)) return;
    await delay(25);
  } while (performance.now() < until);
  assert.fail(`kubectl PID ${result.childPid} is still running`);
});

test('an oversized serialized plan writes the size marker and one count line', t => {
  const c = cluster(t);
  const sample = snapshot.records.find(row => row.pr === 4757);
  const records = Array.from({ length: 350 }, (_, i) => ({
    pr: i + 1, head: sample.head, lane: sample.lane, class: sample.class,
    checks: sample.checks, retry: sample.retry, reason: 'é'.repeat(240),
  }));
  c.set(lane, { records: JSON.stringify(records), updated: snapshot.at });
  const dropped = c.run({ writes: true });
  assert.deepEqual(JSON.parse(dropped.manifest.data.plan), { error: 'dropped: size' });
  assert.equal(dropped.manifest.data.table, '350 rows (plan dropped: size)');
  assert.equal(dropped.manifest.data.source_updated, snapshot.at);

  c.set(lane, { records: JSON.stringify(snapshot.records), updated: snapshot.at });
  const next = c.run({ writes: true });
  assert.equal(checkFixture(next.manifest.data).intent, 'new');
});
