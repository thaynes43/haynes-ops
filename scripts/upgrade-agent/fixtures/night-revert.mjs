// OP753 uses this fixture from lane-merge-step-selftest.mjs. All repository and
// cluster reads are in memory. The two spawned commands are local stubs on PATH.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHIPPED = resolve(HERE, '../../../kubernetes/main/apps/upgrade-agent/shepherd/app/resources');
const REPO = 'thaynes43/haynes-ops', PR = 41, REVERT_PR = 42;
const NOW = Date.parse('2026-12-15T07:10:00Z');
const iso = (offset = 0) => new Date(NOW + offset).toISOString();
const sha = c => c.repeat(40);
const BASE = sha('a'), MERGE = sha('b'), HEAD = sha('c'), LANDED = sha('d'), OTHER = sha('e');
const ROOT = 'kubernetes/main/apps/media/revert-fixture/app';
const FILE = ROOT + '/helmrelease.yaml', VALUES = ROOT + '/values.yaml', EXTRA = ROOT + '/extra.yaml';
const entry = (path, c) => ({ path, sha: sha(c), type: 'blob', mode: '100644' });
const baseEntries = [entry(FILE, '1'), entry(VALUES, '2')], updatedEntries = [entry(FILE, '3'), entry(VALUES, '4')];
const BOT = { login: 'haynes-ops-bot[bot]', type: 'Bot' };
const base = { ref: 'main', repo: { full_name: REPO } };
const pullOf = (patch = {}) => ({ number: REVERT_PR, title: 'Revert "Update example"', state: 'open', merged: false,
  user: BOT, base, commits: 1, head: { ref: 'night/revert-41', sha: HEAD, repo: { full_name: REPO } }, ...patch });

export async function runRevertFixtures({ dir = SHIPPED, selected = null } = {}) {
  const L = await import(join(dir, 'lane-classify.mjs'));
  const M = await import(join(dir, 'night-merge.mjs'));
  const V = await import(join(dir, 'night-verify.mjs'));
  const H = await import(join(dir, 'upgrade-history.mjs'));
  const C = await import(join(dir, 'night-claim.mjs'));
  const R = await import(join(dir, 'record-format.mjs'));
  const { revertPhase } = await import(join(dir, 'run-night.mjs'));
  const rules = L.loadRules(join(dir, 'upgrade-rules.json'));
  rules.night.verify.write_history_events = true;
  rules.night.claim.write = true;
  const token = M.tokenPermissions('{"contents":"write","pull_requests":"write","checks":"read"}');
  const tmp = mkdtempSync(join(tmpdir(), 'op753-'));
  const lockPath = join(tmp, 'lock.json'), callPath = join(tmp, 'merge.json');
  const env = { PATH: tmp, HOME: tmp, GH_TOKEN_FILE: join(tmp, 'absent-token'), FIXTURE_LOCK: lockPath, FIXTURE_MERGE: callPath };
  const lock = () => existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : null;
  const call = () => existsSync(callPath) ? JSON.parse(readFileSync(callPath, 'utf8')) : null;
  const output = (v, status = 0) => ({ status, stdout: JSON.stringify(v) });
  const empty = { items: [] };
  const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const [cmd, ...args] = process.argv.slice(1);
const lockFile = process.env.FIXTURE_LOCK;
const lock = fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf8')) : null;
if (path.basename(cmd) === 'gh' && args[0] === 'pr' && args[1] === 'merge') {
  const denied = process.env.FIXTURE_DENY_MERGE === '1';
  fs.writeFileSync(process.env.FIXTURE_MERGE, JSON.stringify({ lock, args, denied }));
  if (denied) { process.stderr.write('Resource not accessible by integration (HTTP 403)'); process.exit(1); }
  process.exit(0);
}
if (path.basename(cmd) !== 'kubectl' || !['create', 'replace'].includes(args[0])) process.exit(11);
const next = JSON.parse(fs.readFileSync(0, 'utf8'));
if (next.metadata.name !== 'upgrade-change-lock' ||
    (args[0] === 'create' ? !!lock : !lock || next.metadata.resourceVersion !== lock.metadata.resourceVersion)) process.exit(12);
next.metadata.resourceVersion = String(Number(lock?.metadata.resourceVersion || 0) + 1);
fs.writeFileSync(lockFile, JSON.stringify(next));
process.stdout.write(JSON.stringify(next));
`;
  writeFileSync(join(tmp, 'kubectl'), stub, { mode: 0o755 });
  writeFileSync(join(tmp, 'gh'), stub, { mode: 0o755 });

  const world = ({ existing = false, lockData = null } = {}) => {
    rmSync(lockPath, { force: true });
    rmSync(callPath, { force: true });
    if (lockData) writeFileSync(lockPath, JSON.stringify({ metadata: { name: M.LOCK.name, resourceVersion: '8' }, data: lockData }));
    const w = { pull: existing ? pullOf() : null, branch: existing ? HEAD : null, writes: [], other: false,
      checks: M.REQUIRED_CHECKS.map((name, i) => ({ name, head_sha: HEAD, status: 'completed', conclusion: 'success', completed_at: iso(-1000), id: i + 1 })) };
    const trees = new Map([[sha('5'), baseEntries], [sha('6'), updatedEntries]]);
    const commits = new Map([[BASE, { sha: BASE, tree: { sha: sha('5') }, parents: [{ sha: sha('0') }] }],
      [MERGE, { sha: MERGE, tree: { sha: sha('6') }, parents: [{ sha: BASE }] }]]);
    if (existing) commits.set(HEAD, { sha: HEAD, tree: { sha: sha('5') }, parents: [{ sha: MERGE }] });
    const ks = { items: [{ metadata: { name: 'revert-fixture', namespace: 'media', generation: 2 }, spec: { path: './' + ROOT },
      status: { inventory: { entries: [] }, observedGeneration: 2, lastAppliedRevision: `main@sha1:${BASE}`,
        lastAttemptedRevision: `main@sha1:${MERGE}`, conditions: [{ type: 'Ready', status: 'False', reason: 'Failed' },
          { type: 'Reconciling', status: 'True', reason: 'Progressing' }] } }] };
    const source = { items: [{ metadata: { name: 'haynes-ops', namespace: 'flux-system', generation: 1 },
      status: { observedGeneration: 1, artifact: { revision: `main@sha1:${BASE}` }, conditions: [{ type: 'Ready', status: 'True' }] } }] };
    const fileCommit = { commit: { committer: { date: iso(-60000) }, message: 'Fixture update (#41)' }, files: [{ filename: FILE }] };
    const checks = L.expectedChecks([FILE, VALUES], rules).expected;
    const view = { number: REVERT_PR, state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'night/revert-41',
      headRefOid: HEAD, isCrossRepository: false, author: { login: 'app/haynes-ops-bot', is_bot: true }, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      files: [FILE, VALUES].map(path => ({ path })), changedFiles: 2, commits: [{ oid: HEAD, committedDate: iso(-20000) }],
      statusCheckRollup: checks.map(({ workflow, check }) => ({ __typename: 'CheckRun', workflowName: workflow, name: check,
        status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: iso(-10000), completedAt: iso(-1000) })) };
    const merged = () => call() && !call().denied;
    const freshMain = () => merged() ? LANDED : w.other ? OTHER : MERGE;
    const handle = (cmd, args) => {
      assert.ok(cmd === 'gh' || cmd === 'kubectl', `unexpected command ${cmd}`);
      if (cmd === 'kubectl') {
        assert.equal(args[0], 'get');
        if (args.includes('metadata.name=upgrade-lane-state')) return w.controlUnreadable ? null
          : w.paused ? { items: [{ metadata: { name: 'upgrade-lane-state' }, data: { pause: 'fixture' } }] } : empty;
        if (args.includes('metadata.name=upgrade-change-lock')) return { items: lock() ? [lock()] : [] };
        if (args[1].startsWith('kustomizations')) return ks;
        if (args[1].startsWith('gitrepositories') && w.otherFetched) {
          const fetched = structuredClone(source);
          fetched.items[0].status.artifact.revision = `main@sha1:${OTHER}`;
          return fetched;
        }
        if (args[1].startsWith('gitrepositories')) return source;
        return empty;
      }
      if (args[0] === 'pr') {
        assert.equal(args[1], 'view');
        return args.at(-1).includes('mergedAt') && merged()
          ? { state: 'MERGED', headRefOid: HEAD, mergedAt: iso(), mergeCommit: { oid: LANDED } } : view;
      }
      const name = args[1].slice(`repos/${REPO}/`.length);
      if (name === `pulls/${PR}`) return { number: PR, merged: true, merge_commit_sha: MERGE, base, title: 'Update example' };
      if (name === `pulls/${REVERT_PR}`) return merged() ? { ...w.pull, state: 'closed', merged: true,
        merge_commit_sha: LANDED, merged_by: BOT, merged_at: iso() } : w.pull;
      if (name.startsWith('pulls?')) return w.pull ? [{ number: REVERT_PR }] : [];
      if (name.startsWith('git/matching-refs/')) return w.branch ? [{ ref: 'refs/heads/night/revert-41', object: { sha: w.branch } }] : [];
      if (name === 'git/ref/heads/main') return { object: { sha: freshMain() } };
      if (name.startsWith('git/commits/')) {
        const id = name.split('/').at(-1);
        if (id === LANDED && merged()) return { sha: LANDED, tree: { sha: sha('5') }, parents: [{ sha: MERGE }] };
        return commits.get(id) ?? null;
      }
      if (name.startsWith('git/trees/')) {
        const id = name.split('/').at(-1).split('?')[0];
        return trees.has(id) ? { sha: id, truncated: false, tree: trees.get(id) } : null;
      }
      if (name.startsWith('compare/')) {
        const [from, to] = name.slice(8).split('?')[0].split('...');
        let commits = [];
        if (to === 'main') {
          if (from === BASE) commits.push(MERGE);
          if (w.other && from !== OTHER) commits.push(OTHER);
        }
        const behind = to === HEAD && from !== MERGE;
        return { base_commit: { sha: from }, status: behind ? 'diverged' : commits.length ? 'ahead' : 'identical',
          ahead_by: commits.length, total_commits: commits.length, behind_by: behind ? 1 : 0, commits: commits.map(sha => ({ sha, ...fileCommit })) };
      }
      if (name.startsWith('commits?')) return name.includes('since=') ? [] : [{ ...fileCommit, sha: MERGE, parents: [{ sha: BASE }] }];
      if (name.endsWith('/check-runs?per_page=100')) return { total_count: w.checks.length, check_runs: w.checks };
      if (name === `commits/${MERGE}` || name === `commits/${OTHER}`) return fileCommit;
      throw new Error(`unhandled fixture read ${name}`);
    };
    w.run = (cmd, args) => JSON.stringify(handle(cmd, args));
    w.spawn = (cmd, argv, { input }) => {
      assert.equal(cmd, 'gh');
      assert.deepEqual(argv.slice(0, 3), ['api', '--method', 'POST']);
      const name = argv[3].slice(`repos/${REPO}/`.length);
      const body = JSON.parse(input);
      w.writes.push({ name, body });
      if (name === 'git/trees') {
        const result = new Map(trees.get(body.base_tree).map(e => [e.path, e]));
        for (const e of body.tree) if (e.sha) result.set(e.path, e); else result.delete(e.path);
        trees.set(sha('7'), [...result.values()]);
        return output({ sha: sha('7') });
      }
      if (name === 'git/commits') {
        commits.set(HEAD, { sha: HEAD, tree: { sha: body.tree }, parents: body.parents.map(sha => ({ sha })) });
        return output({ sha: HEAD });
      }
      if (name === 'git/refs') {
        w.branch = body.sha;
        return output({ ref: body.ref, object: { sha: body.sha } });
      }
      assert.equal(name, 'pulls');
      assert.equal(body.base, 'main');
      assert.equal(body.head, 'night/revert-41');
      w.pull = pullOf();
      return output(w.pull);
    };
    return w;
  };
  const itemId = 'renovate-pr:' + '1'.repeat(24);
  const initial = (state = 'merged_unverified') => {
    const doc = H.emptyDoc();
    doc.items[itemId] = { name: 'example/image', from: '1.0.0', to: '1.1.0', type: 'minor', pr: PR,
      base: { state, at: iso(-120000), pr: PR, attempts: 1, by: 'lane', rollback: { pr: PR, sha: MERGE, at: iso(-120000) } } };
    return doc;
  };
  const append = (doc, events) => {
    const plan = H.planHistory({ doc, records: [], openPrs: [], at: iso(), repo: REPO, cfg: H.historyConfig(rules), rules,
      scan: { ok: false }, backfilling: false, renovateAuthors: rules.renovate_pr_authors, verifyEvents: events });
    assert.deepEqual(plan.notes.unrecorded, []);
    return plan.doc;
  };
  const failure = doc => {
    const cand = V.candidatesOf(doc, { practice: false }).list[0];
    const facts = [{ fact: 'image', result: 'fail', class: 'wrong-image', detail: 'wrong image' }];
    const other_changes = { complete: true, changes: [] };
    const rec = { ...V.verdictOf(facts, other_changes), pr: PR, item: itemId, practice: false, merge_commit: MERGE,
      verdict_at: iso(), facts, other_changes };
    return { rec, events: V.eventsFor(cand, rec, iso(), REPO) };
  };
  const deps = data => ({ read: () => ({ found: !!data, cm: { metadata: { resourceVersion: '1' }, data } }),
    signature: () => ({ ok: true, sig: 'aaaaaaaaaaaa', ids: [] }), write: () => assert.fail('a claim write was not expected') });
  const phase = (w, doc, patch = {}) => revertPhase({ mode: 'live', write: true, drill: '', history: H.replay(doc), ver: {},
    V, H, C, rules, token, run: w.run, env, now: NOW, clock: () => NOW, holder: 'upgrade-night/fixture/roll-back',
    claimDeps: deps(), proveHistory: () => true, open: args => M.openRevert({ ...args, spawn: w.spawn }), ...patch });
  const merge = (w, target = L.revertTarget(REPO, PR, w.run)) => M.laneMergeStep({ mode: 'live', rules, run: w.run, env,
    clock: () => NOW, tickStartedAt: NOW, token, takeAllowed: true, holder: 'upgrade-night/fixture/roll-back',
    authorizeRevert: () => null, windowOpen: () => ({ open: true }), liveClasses: [],
    subject: { pr: REVERT_PR, head: HEAD, class: 'lane-revert', chosen: true, revert: target,
      scope: { own: ['media/revert-fixture'], chain: ['media/revert-fixture'], targets: [ROOT], namespaces: ['media'] } } });
  const postMergeLock = { holder: 'upgrade-night/earlier/held', expires_at: iso(90e3), phase: 'merged-awaiting-verification',
    mode: 'live', pr: String(PR), merge_commit: MERGE };
  let count = 0;
  const test = (name, fn) => {
    if (selected && selected !== name) return;
    try { fn(); } catch (e) { throw new Error(`OP753 fixture ${name}: ${e.message}`, { cause: e }); }
    count++;
  };
  try {
    test('paused-genuine-open-merge-recovery', () => {
      const doc = initial(), failed = append(doc, failure(doc).events);
      const w = world();
      w.paused = true;
      const held = structuredClone(rules);
      held.night.manual_holds[PR] = MERGE;
      held.night.manual_holds[REVERT_PR] = HEAD;
      assert.match(L.manualHold(REVERT_PR, HEAD, held), /manual hold/);
      const result = phase(w, failed, { stopped: true, drill: '99', rules: held });
      assert.equal(result.outcome, 'revert PR open');
      assert.deepEqual(w.writes.map(x => x.name), ['git/trees', 'git/commits', 'git/refs', 'pulls']);
      const opened = append(failed, result.events);
      const merged = phase(w, opened, { stopped: true, rules: held });
      assert.equal(merged.step.verdict.verdict, 'merged', JSON.stringify(merged.step.verdict));
      assert.deepEqual(call().args, M.mergeArgv(REPO, REVERT_PR, HEAD));
      const recovery = append(opened, merged.events);
      assert.equal(phase(w, recovery, { stopped: true }).outcome, 'night stopped: verifying recovery');
      const candidate = V.candidatesOf(recovery, { practice: false }).list[0];
      assert.equal(candidate.merge_commit, LANDED);
      const healthy = { verdict: 'verified', facts: [{ fact: 'stable', result: 'pass' }], why: 'recovered' };
      const complete = append(recovery, V.eventsFor(candidate, healthy, iso(), REPO));
      assert.equal(H.replay(complete).items.get(itemId).item.state, 'reverted');
      assert.equal(phase(w, complete, { stopped: true }).outcome, 'night stopped after revert');
    });
    test('paused-rollback-still-requires-lock-claim-and-exact-head-checks', () => {
      const doc = initial(), failed = append(doc, failure(doc).events);
      const setup = world();
      const opened = append(failed, phase(setup, failed).events);
      const held = world({ existing: true, lockData: { ...postMergeLock, merge_commit: OTHER } });
      held.paused = true;
      assert.match(phase(held, opened, { stopped: true }).step.lock.why, /held by/);
      assert.equal(call(), null);

      const claimed = world({ existing: true });
      claimed.paused = true;
      const claimDeps = deps({ bbbbbbbbbbbb: JSON.stringify({ holder: 'triage', attempted: 1, result: 'inprogress',
        ids: ['flux/Kustomization/media/revert-fixture'] }) });
      assert.equal(phase(claimed, opened, { claimDeps, stopped: true }).outcome, 'revert held by claim');
      assert.equal(call(), null);
      assert.equal(claimed.writes.length, 0);

      const red = world({ existing: true });
      red.paused = true;
      red.checks[0].conclusion = 'failure';
      assert.match(phase(red, opened, { stopped: true }).step.verdict.pr_refusals.join(), /missing, stale or not green/);
      assert.equal(call(), null);

      const missing = world({ existing: true });
      missing.paused = true;
      missing.checks.shift();
      assert.match(phase(missing, opened, { stopped: true }).step.verdict.pr_refusals.join(), /missing, stale or not green/);
      assert.equal(call(), null);
    });
    test('pause-exception-rejects-unknown-control-drills-and-fresh-verdicts', () => {
      const doc = initial(), failed = append(doc, failure(doc).events);
      const unknown = world();
      unknown.controlUnreadable = true;
      assert.equal(phase(unknown, failed, { proveHistory: () => assert.fail('unreadable pause must precede the history write') }).outcome, 'revert held by pause control');
      assert.equal(unknown.writes.length, 0);

      const w = world();
      w.paused = true;
      const fresh = failure(doc);
      assert.match(phase(w, doc, { stopped: true, ver: { records: { [itemId]: fresh.rec } } }).outcome, /recording the failed verification first/);
      const target = L.revertTarget(REPO, PR, w.run);
      assert.equal(M.openRevert({ mode: 'live', token, target, rules, run: w.run, env,
        owedRevert: { pr: PR, sha: OTHER }, authorize: () => null, spawn: w.spawn }).outcome, 'write-stopped');
      assert.equal(w.writes.length, 0);
      const done = initial('done');
      assert.equal(phase(w, done, { drill: String(PR) }), null);
      w.paused = false;
      const drill = append(done, phase(w, done, { drill: String(PR) }).events);
      w.paused = true;
      assert.equal(phase(w, drill, { drill: String(PR), stopped: true }), null);
      assert.equal(w.writes.length, 0);
      assert.equal(phase(w, failed, { mode: 'dryrun', stopped: true }).outcome, 'would revert');
      assert.equal(w.writes.length, 0);
    });
    test('regression-opens-exact-revert', () => {
      const w = world(), doc = initial(), failed = failure(doc);
      const dry = phase(w, doc, { mode: 'dryrun', ver: { records: { [itemId]: failed.rec } } });
      assert.equal(dry.outcome, 'would revert');
      assert.equal(dry.merge_commit, MERGE);
      assert.equal(w.writes.length, 0);
      assert.match(phase(w, doc, { ver: { records: { [itemId]: failed.rec } } }).outcome, /recording the failed verification/);
      assert.equal(w.writes.length, 0);
      const ambiguous = { ...failed.rec, attribution: 'cannot-tell-which-change' };
      assert.equal(phase(w, doc, { ver: { records: { [itemId]: ambiguous } } }), null);
      const saved = append(doc, failed.events);
      const opened = phase(w, saved);
      assert.equal(opened.outcome, 'revert PR open', opened.reason);
      assert.equal(opened.record.class, 'lane-revert');
      assert.deepEqual(w.writes.map(x => x.name), ['git/trees', 'git/commits', 'git/refs', 'pulls']);
      assert.deepEqual(w.writes[0].body.tree, baseEntries);
      assert.deepEqual(w.writes[1].body.parents, [MERGE]);
      assert.deepEqual(w.writes[2].body, { ref: 'refs/heads/night/revert-41', sha: HEAD });
      assert.equal(phase(w, saved).outcome, 'revert PR open');
      assert.equal(w.writes.length, 4, 'retry after lost history write reuses the same PR');
      const held = phase(w, saved, { proveHistory: () => false });
      assert.equal(held.outcome, 'revert owed, cannot write history');
    });
    test('classifier-exact-inverse-only', () => {
      const w = world({ existing: true });
      const evidence = L.revertEvidence(REPO, 'night/revert-41', HEAD, w.run);
      const classify = (pull, proof = evidence) => L.classify({ pull, revertEvidence: proof, author: pull.user.login, files: [FILE] }, rules);
      assert.equal(classify(w.pull).lane, 'lane-revert');
      assert.notEqual(classify(pullOf({ user: { login: 'someone-else[bot]', type: 'Bot' } })).class, 'lane-revert');
      assert.notEqual(classify(pullOf({ head: { ...w.pull.head, ref: 'night/revert-99' } })).class, 'lane-revert');
      assert.notEqual(classify(pullOf({ commits: 2 })).class, 'lane-revert');
      const extra = new Map([...evidence.after, [EXTRA, entry(EXTRA, '8')]]);
      assert.notEqual(classify(w.pull, { ...evidence, after: extra }).class, 'lane-revert');
      const missing = new Map([...evidence.after, [VALUES, entry(VALUES, '4')]]);
      assert.notEqual(classify(w.pull, { ...evidence, after: missing }).class, 'lane-revert');
      const different = new Map([...evidence.after, [FILE, entry(FILE, '9')]]);
      assert.notEqual(classify(w.pull, { ...evidence, after: different }).class, 'lane-revert');
    });
    test('dry-run-drill-plans-only', () => {
      const w = world();
      const r = phase(w, initial('done'), { mode: 'dryrun', drill: String(PR) });
      assert.deepEqual([r.outcome, r.pr, r.merge_commit, r.writes], ['would revert (drill)', PR, MERGE, 0]);
      assert.equal(w.writes.length, 0);
      const target = L.revertTarget(REPO, PR, w.run);
      assert.equal(M.openRevert({ mode: 'dryrun', token, target, rules, run: w.run, env,
        authorize: () => null, spawn: w.spawn }).outcome, 'refused');
      assert.equal(w.writes.length, 0);
    });
    test('lock-and-settle', () => {
      let w = world({ existing: true, lockData: postMergeLock });
      const s = merge(w);
      assert.equal(s.verdict.verdict, 'merged', JSON.stringify(s.verdict));
      assert.equal(call().lock.data.phase, 'merging');
      assert.equal(call().lock.data.pr, String(REVERT_PR));
      assert.deepEqual(call().args, M.mergeArgv(REPO, REVERT_PR, HEAD));
      assert.deepEqual(call().args.slice(-2), ['--match-head-commit', HEAD]);
      w = world({ existing: true, lockData: { ...postMergeLock, merge_commit: OTHER } });
      assert.match(merge(w).lock.why, /held by/);
      assert.equal(call(), null);
      w = world({ existing: true, lockData: postMergeLock });
      w.other = true;
      w.otherFetched = true;
      assert.match(merge(w).verdict.lane_refusals.join(), /another change reaches the revert scope/);
      assert.equal(call(), null);
      assert.equal(lock().data.merge_commit, MERGE, 'a refusal restores the original hold');
    });
    test('checks-bound-to-revert-head', () => {
      for (const change of [
        w => { w.checks[0].conclusion = 'failure'; },
        w => { w.checks.shift(); },
        w => { w.checks[0].head_sha = OTHER; },
        w => { w.checks[0].completed_at = iso(-8 * 864e5); },
      ]) {
        const w = world({ existing: true, lockData: postMergeLock });
        change(w);
        const s = merge(w);
        assert.equal(s.verdict.verdict, 'refused');
        assert.match(s.verdict.pr_refusals.join(), /missing, stale or not green on the revert head/);
        assert.equal(call(), null);
      }
    });
    test('recovery-stops-night-and-remembers-version', () => {
      const doc = initial(), failed = append(doc, failure(doc).events);
      const w = world();
      const opened = append(failed, phase(w, failed).events);
      const result = phase(w, opened);
      assert.equal(result.step.verdict.verdict, 'merged', JSON.stringify(result.step.verdict));
      const merged = append(opened, result.events);
      const recovery = V.candidatesOf(merged, { practice: false }).list[0];
      assert.equal(recovery.merge_commit, LANDED);
      assert.equal(recovery.packages[0].to, '1.0.0');
      const record = { verdict: 'verified', facts: [{ fact: 'stable', result: 'pass' }], why: 'recovered' };
      const restored = append(merged, V.eventsFor(recovery, record, iso(), REPO));
      assert.equal(H.replay(restored).items.get(itemId).item.state, 'reverted');
      assert.equal(phase(w, restored).outcome, 'night stopped after revert');
      const facts = { author: 'app/renovate', head_sha: HEAD, files: [FILE], packages: [{ name: 'example/image', from: '1.0.0', to: '1.1.0' }] };
      assert.equal(L.classify(facts, rules, { historyItems: H.historyItems(restored) }).class, 'reverted');
      assert.equal(L.classify(facts, rules, { historyItems: H.historyItems(restored) }).lane, 'BLOCKED');
      assert.equal(R.rememberedReverted(H.historyItems(restored), 'example/image', '1.1.1').length, 0);

      const drill = initial('done');
      const request = phase(world(), drill, { drill: String(PR) });
      assert.equal(request.events[0].type, 'drill-requested');
      const d1 = append(drill, request.events);
      const dw = world();
      const d2 = append(d1, phase(dw, d1, { drill: String(PR) }).events);
      const d3 = append(d2, phase(dw, d2, { drill: String(PR) }).events);
      const dc = V.candidatesOf(d3, { practice: false }).list[0];
      const d4 = append(d3, V.eventsFor(dc, record, iso(), REPO));
      assert.equal(L.classify(facts, rules, { historyItems: H.historyItems(d4) }).class, 'reverted');
      assert.equal(phase(dw, d4, { drill: String(PR) }).events.length, 0);
      const clear = phase(dw, d4).events;
      assert.equal(clear[0].type, 'drill-cleared');
      const d5 = append(d4, clear);
      assert.notEqual(L.classify(facts, rules, { historyItems: H.historyItems(d5) }).class, 'reverted');
    });
    test('triage-claim-blocks-revert', () => {
      const w = world(), doc = initial(), failed = append(doc, failure(doc).events);
      const claimDeps = deps({ bbbbbbbbbbbb: JSON.stringify({ holder: 'triage', attempted: 1, result: 'inprogress',
        ids: ['flux/Kustomization/media/revert-fixture'] }) });
      const r = phase(w, failed, { claimDeps });
      assert.equal(r.outcome, 'revert held by claim');
      assert.equal(r.claim_holder, 'triage');
      assert.equal(w.writes.length, 0);
    });
    test('claim-reconciles-from-history', () => {
      const item = { state: 'reverted', rollback: { pr: PR, recovery: 'verified' } };
      let current = { holder: 'lane', pr: PR, lane_state: 'reverting' };
      let conflicts = 1;
      const claimDeps = { read: () => ({ found: true, cm: { metadata: { resourceVersion: '1' }, data: { aaaaaaaaaaaa: JSON.stringify(current) } } }),
        write: (_verb, manifest) => {
          if (conflicts-- > 0) return { ok: false, detail: 'conflict' };
          current = JSON.parse(manifest.data.aaaaaaaaaaaa);
          return { ok: true };
        } };
      const items = new Map([[itemId, { item }]]);
      assert.equal(C.syncRevertClaims(items, NOW, claimDeps)[0].ok, false);
      assert.equal(C.syncRevertClaims(items, NOW, claimDeps)[0].ok, true);
      assert.equal(current.lane_state, 'reverted');
      assert.equal(C.syncRevertClaims(items, NOW, claimDeps).length, 0);
    });
    test('revert-denial-is-durable', () => {
      const w = world(), doc = initial(), failed = append(doc, failure(doc).events);
      const opened = append(failed, phase(w, failed).events);
      const denied = phase(w, opened, { env: { ...env, FIXTURE_DENY_MERGE: '1' } });
      assert.equal(denied.step.verdict.merge_denied, true);
      const escalated = append(opened, denied.events);
      rmSync(callPath);
      assert.equal(phase(w, escalated).outcome, 'night stopped: revert needs a person');
      assert.equal(call(), null);
    });
    test('held-revert-expires', () => {
      const w = world(), doc = initial(), failed = append(doc, failure(doc).events);
      const opened = append(failed, phase(w, failed).events);
      w.other = true;
      w.otherFetched = true;
      assert.equal(phase(w, opened).outcome, 'revert merge held');
      const expired = NOW + rules.night.claim.max_work_seconds * 1000;
      const end = phase(w, opened, { now: expired, clock: () => expired });
      assert.equal(end.events[0]?.class, 'revert-time-box');
      assert.equal(call(), null);
      const d = append(opened, end.events);
      assert.equal(phase(w, d, { now: expired, clock: () => expired }).outcome, 'night stopped: revert needs a person');
      assert.equal(phase(w, d, { now: expired + 864e5, clock: () => expired + 864e5 }), null);
      const facts = { author: 'app/renovate', head_sha: HEAD, files: [FILE], packages: [{ name: 'example/image', from: '1.0.0', to: '1.1.0' }] };
      assert.equal(L.classify(facts, rules, { historyItems: H.historyItems(d) }).class, 'revert-failed');
      const resolution = H.makeEvent({ item_id: itemId, type: 'resolved', from: 'escalated', to: 'closed', at: new Date(expired + 1).toISOString(),
        actor: { kind: 'person' }, recorded_by: 'lane', attempt: 1, reason: 'fixture resolution', carrier: { repo: REPO, pr: PR } });
      assert.notEqual(L.classify(facts, rules, { historyItems: H.historyItems(append(d, [resolution])) }).class, 'revert-failed');
    });
    test('claim-landing-at-budget-boundary', () => {
      const w = world(), doc = initial(), failed = append(doc, failure(doc).events);
      const sig = 'aaaaaaaaaaaa', ids = ['flux/Kustomization/media/revert-fixture'];
      let saved, remaining = 1;
      const claimDeps = {
        read: () => ({ found: !!saved, cm: { metadata: { resourceVersion: '3' }, data: saved } }),
        signature: () => ({ ok: true, sig, ids }),
        budget: { left: () => remaining, why: 'fixture budget' },
        write: (_verb, manifest) => { saved = manifest.data; remaining = 0; return { ok: true }; },
      };
      const exhausted = phase(w, failed, { claimDeps });
      assert.equal(exhausted.claim.outcome, 'budget-exhausted');
      assert.equal(JSON.parse(saved[sig]).holder, 'lane');
      assert.equal(w.writes.length, 0);
      remaining = 1;
      const resumed = phase(w, failed, { claimDeps });
      assert.equal(resumed.claim.outcome, 'claimed');
      assert.equal(resumed.outcome, 'revert PR open');
    });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  assert.ok(count, `no OP753 fixture matched ${selected}`);
  return count;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const count = await runRevertFixtures({ dir: process.env.OP753_RESOURCES || SHIPPED, selected: process.argv[2] });
  console.log(`${count} OP753 fixtures passed`);
}
