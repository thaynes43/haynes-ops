#!/usr/bin/env node
// Self-test for the read-only verifier of the night lane (story 553): night-verify.mjs.
//
// WHY THIS EXISTS
// ---------------
// After a merge the lane must prove the rollout healthy from facts it reads on its own ticks,
// never pass on a fact it could not read, never charge a failure to its update without
// positive evidence that the update did it (the principle of the review of PR 4880), and,
// while it only practises, never write the history. This test pins, against fakes (no
// cluster, no network), on the real facts of the five Renovate merges of 2026-11-13
// (fixtures/verify-20261113.json, captured read-only):
//   1. statically: no process API, one GET fetch, every read through the runner it is given;
//      git ships practice on and history events off; the scripts ConfigMap carries the file;
//      run-night.mjs runs it once, before the history, and hands only its events on;
//   2. the real night: two ticks at least min_stable_seconds apart verify #4869, #4870, #4873
//      and #4874; #4871 has no cluster effect; one tick is not yet;
//   3. each failure mode as a failed verdict and, on the lane's own merge, a revert decision
//      (verification-failed), each on positive evidence;
//   4. not yet and cannot tell (an unreadable fact never passes), the story-755 read named;
//   5. other changes after the merge and before it (L4);
//   6. own images and their pin (H2): identified by what it pins, never failed on absence;
//   7. practice never reaches the history; the lane's own events only with the setting on;
//   8. the practice bound, the memory (L3), the per-tick cap, the fair order, the time budget
//      before every shared read (L1), needs a person after the lane's nights;
//   9. the review of PR 4880: H1 (digests of digits), M1 (CronJobs exercised), M2 (600 s),
//      M3 (attribution by container, nodes, Prometheus restarts), M4 (start errors, Pending,
//      failing sources and HelmReleases on two reads, churn), L5 (init containers and native
//      sidecars), and a test for each mutation the review found surviving;
//  10. the image and version readers;
//  11. story 878: pruning must not turn a stale success (or no old Job) into proof that
//      the last run before the merge succeeded; long or overlapping runs stay unknown;
//  12. story 1600, on the real objects of 2026-12-30 (fixtures/verify-20261230.json): a failure
//      older than the merge, a version a later merge on main replaced, and runner pods that
//      exist only while a job runs are not charged to an update; each has its counter-tests;
//  13. story 1601: the Gatus names an app declares (night.verify.gatus_endpoints), replayed on
//      every definition and series of 2026-12-30 (fixtures/gatus-20261230.json); checks that
//      prove nothing, a series that vanished, a failure read twice;
//  14. story 1605: something shared broke (fixtures/gatus-outages.json, two real outages): an
//      unrelated app is held and judged after it, its own regression still fails, and an update
//      of a shared part is never excused.
//  15. story 1631, on the real objects of 2026-12-31 (fixtures/verify-20261231.json): workloads an
//      operator made count to the target that holds their owner, and to no other; an own image's
//      pin is found in the history of its pins files, also one made by hand; what is given up
//      only for want of proof asks nobody. Each has its counter-tests.
//
// Usage: node scripts/upgrade-agent/lane-verify-selftest.mjs
// Requires: node 24. No network, no cluster access.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RES = join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources');
const L = await import(join(RES, 'lane-classify.mjs'));
const H = await import(join(RES, 'upgrade-history.mjs'));
const RF = await import(join(RES, 'record-format.mjs'));
const V = await import(join(RES, 'night-verify.mjs'));
const M = await import(join(RES, 'night-merge.mjs'));
const N = await import(join(RES, 'run-night.mjs'));
const S = await import(join(RES, 'night-summary.mjs'));
const R = await import(join(RES, 'night-release.mjs'));
const rules = L.loadRules(join(RES, 'upgrade-rules.json'));
const fx = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/verify-20261113.json'), 'utf8'));
const fz = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/verify-20261230.json'), 'utf8'));
const fg = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/gatus-20261230.json'), 'utf8'));
const fo = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/verify-20261231.json'), 'utf8'));
const controllers755 = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/controllers-755.json'), 'utf8'));
const REPO = 'thaynes43/haynes-ops';

let fails = 0, passes = 0;
const ok = (cond, name, detail = '') => { if (cond) passes++; else { fails++; console.log(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`); } };
const iso = t => new Date(t).toISOString();
const T1 = Date.parse('2026-11-13T13:00:00Z'), T2 = T1 + 15 * 60e3, T3 = T2 + 15 * 60e3;
const DAY = 864e5;
const PRS = [4869, 4870, 4871, 4873, 4874];
const sha = n => fx.prs.find(p => p.number === n).mergeCommit.oid;

// ── the fake world: GitHub's reads and kubectl get, served from the fixture ───────────────
const commitsOf = w => [{ sha: fx.oldest_commit.sha, at: fx.prs.find(p => p.mergeCommit.oid === fx.oldest_commit.sha).mergedAt, subject: 'oldest', pr: null, author: 'renovate[bot]', files: fx.oldest_commit.files }, ...fx.range.commits, ...(w.extraCommits || [])];
function serve(w, cmd, argv) {
  const a = argv.join(' ');
  if (cmd === 'kubectl') {
    const ns = argv[argv.indexOf('-n') + 1];
    if (/kustomizations/.test(a)) return w.fail?.ks ? null : w.ks;
    if (/helmreleases/.test(a)) return w.fail?.hr ? null : w.hr;
    if (/gitrepositories/.test(a)) return { items: [w.source] };
    if (/ocirepositories|helmcharts/.test(a)) return { items: w.charts || [] };
    if (/ get nodes /.test(` ${a} `)) return w.nodes ?? null;
    if (/^(get (deployments|statefulsets|daemonsets)\.apps)/.test(a)) { const kind = argv[1].split('.')[0]; return w.fail?.[kind] ? null : { items: (w.controllers?.[kind]?.items || []).filter(c => (argv.includes('-A') || c.metadata.namespace === ns)) }; }
    if (/ get pods /.test(` ${a} `)) return w.fail?.pods ? null : (w.pods[ns]?.pods || { items: [] });
    if (/ get cronjobs /.test(` ${a} `)) return w.pods[ns]?.cronjobs || { items: [] };
    if (/ get jobs /.test(` ${a} `)) return w.fail?.jobs ? null : (w.pods[ns]?.jobs || { items: [] });
    if (/configmaps/.test(a)) return { items: w.ledger ? [w.ledger] : [] };
    return null;
  }
  if (cmd !== 'gh') return null;
  const list = commitsOf(w), idx = s => list.findIndex(c => c.sha === s);
  let m;
  if ((m = /compare\/([0-9a-f]{40})\.\.\.main\?/.exec(a))) {
    if (w.fail?.range) return null;
    const after = list.slice(idx(m[1]) + 1);
    return { status: after.length ? 'ahead' : 'identical', ahead_by: after.length, behind_by: 0, total_commits: after.length,
      commits: after.map(c => ({ sha: c.sha, parents: [{ sha: '0'.repeat(40) }], commit: { committer: { date: c.at }, message: `${c.subject}${c.pr ? ` (#${c.pr})` : ''}` }, author: { login: c.author }, committer: { login: 'web-flow' } })) };
  }
  if ((m = /compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})/.exec(a))) { const i = idx(m[1]), j = idx(m[2]); return i < 0 || j < 0 ? null : { status: j === i ? 'identical' : j > i ? 'ahead' : 'behind' }; }
  if ((m = /repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})$/.exec(argv.at(-1)))) { if (w.fail?.commit === m[1]) return null; const c = [...(w.oldCommits || []), ...list].find(x => x.sha === m[1]); return c ? { sha: c.sha, files: c.files.map(filename => ({ filename, patch: (c.patches ?? w.merge)?.[filename] })) } : null; }
  if ((m = /commits\?sha=(main|[0-9a-f]{40})&path=([^&]+)&per_page=30$/.exec(a))) return w.fail?.log ? null : [...(w.oldCommits || []), ...list.slice(0, m[1] === 'main' ? undefined : idx(m[1]) + 1)].filter(c => c.files.includes(decodeURIComponent(m[2]))).reverse().slice(0, 30).map(c => ({ sha: c.sha, commit: { committer: { date: c.at }, message: `${c.subject}${c.pr ? ` (#${c.pr})` : ''}` } }));
  if (/commits\?sha=main&path=/.test(a)) return w.installed === undefined ? null : [w.installed.map(x => ({ sha: x.sha, commit: { committer: { date: x.at } } }))];
  if ((m = /actions\/runs\?head_sha=([0-9a-f]{40})/.exec(a))) return w.runs?.[m[1]] === undefined ? null : { workflow_runs: w.runs[m[1]] };
  if (argv[0] === 'pr' && argv[1] === 'view' && argv.includes('commits')) { const d = w.prHead?.[argv[2]]; return d ? { commits: [{ committedDate: '2026-01-01T00:00:00Z' }, { committedDate: d }] } : null; }
  return null;
}
function fake(w) {
  const calls = [];
  const run = (cmd, argv, o = {}) => {
    calls.push(`${cmd} ${argv.join(' ')}`);
    if (!L.isReadOnlyCommand(cmd, argv)) throw new Error(`a command that is not a read: ${cmd} ${argv.slice(0, 3).join(' ')}`);
    const out = serve(w, cmd, argv);
    if (out === null) { if (o.allowFail) return null; throw new Error('read failed'); }
    return JSON.stringify(out);
  };
  return { run, calls };
}
const READY_NODE = (n, boot = 'boot-1', since = '2026-11-01T00:00:00Z') => ({ metadata: { name: n }, status: { nodeInfo: { bootID: boot }, conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: since }] } });
const world = () => { const controllers = { deployments: { items: [] }, statefulsets: { items: [] }, daemonsets: { items: [] } };
  for (const o of [...fx.ks.items, ...fx.hr.items]) for (const e of o.status?.inventory?.entries || []) {
    const [ns, name, group, kind] = e.id.split('_'); if (group !== 'apps' || !controllers755[kind]) continue;
    const c = structuredClone(controllers755[kind]); c.metadata.namespace = ns; c.metadata.name = name;
    const count = V.podsOf({ kind, ns, name }, fx.pods[ns]?.pods?.items || []).filter(p => !p.metadata.deletionTimestamp && !['Succeeded', 'Failed'].includes(p.status?.phase)).length;
    c.spec.replicas = count;
    if (kind === 'DaemonSet') Object.assign(c.status, { desiredNumberScheduled: count, currentNumberScheduled: count, updatedNumberScheduled: count, numberReady: count, numberAvailable: count });
    else Object.assign(c.status, { replicas: count, updatedReplicas: count, readyReplicas: count, availableReplicas: count });
    controllers[`${kind.toLowerCase()}s`].items.push(c);
  }
  const pods = structuredClone(fx.pods); for (const ns of Object.keys(pods)) for (const p of pods[ns].pods.items) p.spec.nodeName = p.spec.nodeName || 'talosw01'; return { controllers, ks: structuredClone(fx.ks), hr: structuredClone(fx.hr), source: structuredClone(fx.source), pods, alerts: structuredClone(fx.alerts), promStart: '2026-11-01T00:00:00Z', nodes: { items: [READY_NODE('talosw01'), READY_NODE('talosw02')] } }; };
const views = list => list.map(n => fx.prs.find(p => p.number === n));
const vrules = over => ({ ...rules, night: { ...rules.night, verify: { ...rules.night.verify, ...over } } });
// OP1605: what Prometheus answers to the green query, from the raw samples of the same range
const greenOf = m => m && { status: 'success', data: { resultType: 'vector', result: m.data.result.filter(r => r.values.length).map(r => ({ metric: { key: r.metric.key }, value: [0, r.values.some(v => v[1] === '1') ? '1' : '0'] })) } };
const gjOf = w => async url => {
  if (/\/api\/v1\/query\?/.test(url)) {
    const u = new URL(url), at = Number(u.searchParams.get('time')) * 1000, raw = /^max by \(key\) \(max_over_time\((gatus_results_endpoint_success\[\d+s\])\)\)$/.exec(u.searchParams.get('query'))?.[1];
    if (raw) { w.greenRequests?.push(`${at} ${raw}`); u.searchParams.set('query', raw); const a = w.greenUnreadable ? null : greenOf(await gjOf(w)(String(u))); if (a && w.greenLacks) a.data.result = a.data.result.filter(r => !w.greenLacks(r.metric.key)); return a; }
    if (!u.searchParams.get('query')?.startsWith('gatus_results_endpoint_success[')) throw new Error('unexpected query');
    if (w.gatusRequests) w.gatusRequests.push({ at, query: u.searchParams.get('query') });
    if (w.gatusUnreadable || (w.gatusBeforeUnreadable && at < T1)) return null;
    if (w.gatusAnswer) return w.gatusAnswer;
    if (w.gatusAt) return w.gatusAt(at, Number(/\[(\d+)s\]/.exec(u.searchParams.get('query'))[1]));
    const before = at < T1;
    const hit = (x, name) => (Array.isArray(x) ? x.includes(name) : x); // a list: only these endpoints
    const names = w.gatusNames || [...new Set(w.ks.items.flatMap(k => V.inventoryOf(k) || []).filter(e => e.kind === 'ConfigMap' && e.name.endsWith('-gatus-ep')).map(e => e.name.slice(0, -'-gatus-ep'.length)))];
    const rows = names.map(name => ({ metric: { group: 'internal', name: w.gatusWrongName || name, key: `internal_${name}` }, values: [[(at - (w.gatusAgeMs ?? 100)) / 1000, hit(before ? w.gatusBeforeFailed : w.gatusFailed, name) ? '0' : '1']] }));
    if (before && w.gatusFlapped) for (const row of rows) if (hit(w.gatusFlapped, row.metric.name)) row.values.unshift([(at - 60e3) / 1000, '0']);
    if (w.gatusDual) rows.push(...rows.map(row => ({ metric: { ...row.metric, group: 'external', key: `external_${row.metric.name}` }, values: [[(at - (before ? 100 : w.gatusExternalAgeMs ?? 100)) / 1000, (before ? w.gatusExternalBeforeFailed : w.gatusExternalFailed) ? '0' : '1']] })));
    if (w.gatusDuplicate) rows.push(...structuredClone(rows));
    const gone = (before ? w.gatusNewKeys : w.gatusGoneKeys) || []; // series that began, or ended, with the update
    return { status: 'success', data: { resultType: 'matrix', result: w.gatusEmpty ? [] : rows.filter(row => !gone.includes(row.metric.key)) } };
  }
  return /runtimeinfo$/.test(url) ? (w.promStart ? { data: { startTime: w.promStart } } : null) : (w.alertsUnreadable ? null : w.alerts);
};
async function tick(w, { prs = PRS, now = T1, prev = null, own = false, cfg = {}, doc = null, onlyPrs = prs, deps = {}, startedAt = now, views: vs = null } = {}) {
  const d = doc || V.docOf(vs || views(prs), { repo: REPO, rules, at: iso(now), actor: own ? { kind: 'lane', login: null } : null });
  const f = fake(w);
  const r = await V.verifyPhase({ rules: vrules(cfg), run: f.run, repo: REPO, now, startedAt, clock: () => now, prevText: prev, onlyPrs,
    deps: { doc: d, alertSubject: N.alertSubject, getJson: gjOf(w), ...deps } });
  return { ...r, calls: f.calls, doc: d, rec: n => Object.values(r.records || {}).find(x => x.pr === n) };
}
const factOf = (rec, name) => (rec?.facts || []).find(f => f.fact === name) || {};
const twice = async (w, o = {}, w2 = w) => { const a = await tick(w, o); const b = await tick(w2, { ...o, now: T2, prev: a.memory, doc: a.doc }); return { a, b }; };
const thrice = async (w, o = {}) => { const { a, b } = await twice(w, o); return { a, b, c: await tick(w, { ...o, now: T3, prev: b.memory, doc: a.doc }) }; };
// #4873 (Traefik) has only DNS checks: two older tests about its app check use the name rule
const NAME_RULE = { gatus_endpoints: {} };
const ksOf = (w, id) => w.ks.items.find(k => L.ksId(k) === id);
const hrOf = (w, id) => w.hr.items.find(h => `${h.metadata.namespace}/${h.metadata.name}` === id);
const podsIn = (w, ns, prefix) => w.pods[ns].pods.items.filter(p => p.metadata.name.startsWith(prefix));
const planWith = (doc, verifyEvents, at) => H.planHistory({ doc: { ...doc, meta: { ...doc.meta, backfill: { at, window: { since: at, until: at }, query: 'q', events: 0, compare: null } } }, records: [], openPrs: [], verdict: null, at, repo: REPO, cfg: H.historyConfig(rules), rules,
  scan: { ok: true, list: [], reverts: [], github_count: 0, window: { since: at, until: at }, query: 'q', repo: REPO }, backfilling: false, renovateAuthors: rules.renovate_pr_authors, verifyEvents });
const stateOf = (doc, id) => H.replay(doc).items.get(id)?.item.state ?? null;
const placePods = (w, ns, prefix, node = 'talosw01') => { for (const p of podsIn(w, ns, prefix)) p.spec.nodeName = node; };

// story 1605: Kustomizations of fixtures/gatus-20261230.json with the Gatus checks they declare
const checked = ids => ids.map(id => { const [namespace, name] = id.split('/');
  return { metadata: { namespace, name }, spec: { path: `./outside/${id}` }, status: { conditions: [{ type: 'Ready', status: 'True' }], inventory: { entries: fg.definitions.filter(d => d.ks === id).map(d => ({ id: `${d.configmap.replace('/', '_')}__ConfigMap` })) } } }; });
const checkedIds = [...new Set(fg.definitions.map(d => d.ks))];
// ... and the samples of every series in (to - seconds, to], one a minute at phase, value(key, name, time) -> '0', '1' or null (no sample)
const minutes = (to, seconds, phase, value) => ({ status: 'success', data: { resultType: 'matrix', result: fg.series.map(([group, name]) => {
  const key = `${group}_${name}`, values = [];
  for (let t = phase + Math.ceil((to - seconds * 1e3 + 1 - phase) / 60e3) * 60e3; t <= to; t += 60e3) { const v = value(key, name, t); if (v) values.push([t / 1e3, v]); }
  return { metric: { group, name, key }, values };
}) } });

// story 1600: commits on main after the update, which Flux fetched and applied
const later = (w, ...commits) => {
  w.extraCommits = [...(w.extraCommits || []), ...commits];
  const revision = `main@sha1:${commits.at(-1).sha}`;
  w.source.status.artifact.revision = revision;
  for (const k of w.ks.items) { k.status.lastAppliedRevision = revision; k.status.lastAttemptedRevision = revision; }
  return w;
};
// story 1600: the real failed Kustomization and its Job, as a part of the target dir (<ns>/<app>)
const withOlder = (w, dir, edit = () => {}) => {
  const { ks: k, job: j } = structuredClone(fz.older), revision = w.source.status.artifact.revision;
  k.spec.path = `./kubernetes/main/apps/${dir}/audit`; delete k.spec.dependsOn;
  k.status.lastAttemptedRevision = revision; k.status.history[0].metadata.revision = revision; k.status.history[0].lastReconciled = iso(T1 - 60e3);
  w.pods['dev-env-system'] = { pods: { items: [] }, cronjobs: { items: [] }, jobs: { items: [j] } };
  w.ks.items.push(k); edit(k, j, w);
  return w;
};

// ── 1. static ───────────────────────────────────────────────────────────────
{
  const strip = s => s.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const src = strip(readFileSync(join(RES, 'night-verify.mjs'), 'utf8'));
  ok(!/child_process/.test(src) && !/(?<![.\w])(spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/.test(src), 'static: night-verify.mjs starts no process (every read goes through the runner it is handed)');
  ok((src.match(/\bfetch\s*\(/g) || []).length === 1 && /fetch\(url, \{ method: 'GET'/.test(src), 'static: one fetch site, GET only (Prometheus)');
  ok((src.match(/\bwriteFileSync\s*\(/g) || []).length === 1 && src.indexOf('writeFileSync(o.state') > src.indexOf('async function main('), 'static: the one file write is the CLI\'s --state, a local file');
  ok(!/applyHistory|writeLaneState|ghWrite|callMerge|takeLock|releaseLock|writePrRecords|runRetry/.test(src), 'static: it calls no writer of the lane (history, state, PR records, lock, merge)');
  // 'rollout' is left out: it is the name of a fact here, and no process can run it
  const MUTATING = /['"](merge|comment|edit|close|reopen|review|push|commit|annotate|label|replace|delete|create|scale|exec|patch|apply|POST|PUT|PATCH|DELETE)['"]/g;
  ok(!(src.match(MUTATING) || []).length, 'static: no mutating verb literal', String(src.match(MUTATING)));
  const cfg = V.verifyConfig(rules);
  ok(cfg.ok, 'config: night.verify in upgrade-rules.json is valid', cfg.why);
  ok(cfg.practice === true && cfg.write_history_events === false, 'config: git ships practice on and the lane\'s history events off');
  ok(cfg.min_stable_seconds === 600 && cfg.needs_person_after_nights >= 1 && cfg.max_replacements >= 2 && cfg.prometheus_restart_slack_seconds > 0 && cfg.pin_wait_pushes === undefined, 'config: a 600 s soak, a bound in the lane\'s nights, a churn count, a Prometheus restart slack; no push count for the pin (H2)');
  ok(cfg.time_budget_seconds < 600 && cfg.max_items_per_tick <= 50 && cfg.max_range_commits <= 250, 'config: per tick the items, the commit range and the time are bounded, under the Job\'s 600s');
  ok(!V.verifyConfig(vrules({ min_stable_seconds: 1 })).ok && !V.verifyConfig(vrules({ needs_person_after_nights: 0 })).ok, 'config: a soak under 60 s or no night bound is refused');
  const kz = readFileSync(join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/kustomization.yaml'), 'utf8');
  ok(/\n\s+- resources\/night-verify\.mjs\n/.test(kz), 'the scripts ConfigMap (upgrade-shepherd-scripts) carries night-verify.mjs');
  const night = strip(readFileSync(join(RES, 'run-night.mjs'), 'utf8'));
  const ordinaryMerge = night.indexOf(': activity.merge({ mode: MODE');
  ok((night.match(/V\.verifyPhase\(/g) || []).length === 1 && night.indexOf('V.verifyPhase(') < night.indexOf('rollback = revertPhase(')
    && ordinaryMerge > night.indexOf('rollback = revertPhase(') && ordinaryMerge < night.indexOf('H.historyPhase('),
  'run-night.mjs: one verify phase, then revert work, then ordinary selection, then history');
  ok(/const planned = MODE === 'live' \? \[\.\.\.\(ver\.events \|\| \[\]\), \.\.\.revertEvents\] : \[\]/.test(night)
    && /const verifyEvents = planned\.filter\(/.test(night) && /H\.historyPhase\(\{[^}]*verifyEvents,/.test(night)
    && !/historyPhase\(\{[^}]*ver\.records/.test(night), 'run-night.mjs: sends only live verifier and revert events to history');
  ok(/await import\('\.\/night-verify\.mjs'\)/.test(night) && /catch \(e\) \{ ver = \{ summary: \{ error:/.test(night), 'run-night.mjs: loads the verifier inside a guarded step; a failure is recorded, not thrown');
  ok(/if \(ver\.memory && !ver\.summary\.error\) \{\s*try \{ verifyOK = writeLaneState\(verifyManifest\([^;]*VERIFY_MANAGER\)\.ok; \}\s*catch \(e\) \{ verifyOK = false; log\(/.test(night)
    && !/stateManifest\(\{[^)]*verify/.test(night), 'run-night.mjs (L3): the memory is written only under its own manager, never in the tick\'s apply or its error record');
  const hist = strip(readFileSync(join(RES, 'upgrade-history.mjs'), 'utf8'));
  ok(/s\.item\.attempts\.at\(-1\)\?\.actor\?\.kind !== 'lane'/.test(hist), 'upgrade-history.mjs: refuses a verifier event unless the lane made the item\'s current attempt');
}

// OP753: run the real verifier through the same apply, image, rollout and soak
// checks with the old version expected and the revert squash as its revision.
{
  const pr = 4870, revertSha = '9'.repeat(40), cfg = { write_history_events: true };
  const doc = V.docOf(views([pr]), { repo: REPO, rules, at: iso(T1), actor: { kind: 'lane', login: null } });
  const candidate = V.candidatesOf(doc, { practice: false }).list[0];
  const d = doc.items[candidate.id], from = d.from;
  const base = { item_id: candidate.id, at: iso(T1 - 60000), actor: { kind: 'lane' }, recorded_by: 'lane',
    attempt: candidate.attempt, carrier: { repo: REPO, pr }, reason: 'isolated recovery fixture' };
  const recoveryDoc = planWith(doc, [
    H.makeEvent({ ...base, type: 'verification-failed', from: 'merged_unverified', to: 'failed', class: 'wrong-image' }),
    H.makeEvent({ ...base, type: 'revert-opened', from: 'failed', to: 'reverting', evidence: { revert_pr: 6000 } }),
    H.makeEvent({ ...base, type: 'revert-merged', from: 'reverting', to: 'reverted_unverified',
      evidence: { revert_pr: 6000, revert_commit: revertSha } }),
  ], iso(T1)).doc;
  const w = world();
  const revision = `main@sha1:${revertSha}`;
  w.source.status.artifact.revision = revision;
  w.extraCommits = [{ sha: revertSha, at: base.at, subject: 'revert', pr: 6000,
    files: fx.range.commits.find(c => c.pr === pr).files }];
  for (const k of w.ks.items) { k.status.lastAppliedRevision = revision; k.status.lastAttemptedRevision = revision; }
  const wrong = structuredClone(w);
  for (const pod of podsIn(w, 'ai', 'piper-')) {
    for (const c of [...(pod.spec.containers || []), ...(pod.status.containerStatuses || [])]) {
      if (typeof c.image === 'string') c.image = c.image.replace(d.to, from);
    }
  }
  const q = await twice(w, { prs: [pr], doc: recoveryDoc, cfg });
  const recovered = q.b.rec(pr);
  ok(q.a.events.length === 0 && factOf(q.a.rec(pr), 'stable').result === 'waiting' &&
    q.b.events[0]?.type === 'recovery-verified' && q.b.events[0]?.evidence.revert_commit === revertSha &&
    recovered.to === from && /2\.5\.2/.test(factOf(recovered, 'image').detail),
  'OP753 recovery uses the revert revision, previous image and a fresh stable soak', JSON.stringify(recovered));
  const wrongRecovery = (await twice(wrong, { prs: [pr], doc: recoveryDoc, cfg })).b;
  ok(!wrongRecovery.events.some(e => e.type === 'recovery-verified') && factOf(wrongRecovery.rec(pr), 'image').result !== 'pass',
    'OP753 recovery cannot pass while the newer image remains installed', wrongRecovery.rec(pr)?.why);
  // story 1605: the recovery of a shared part, healthy, after four other apps failed for one minute: it waits, and is not given up
  const blips = async (cfg2, minute, edit = () => {}) => { let r, path = []; for (let i = 0; i < 6 && !r?.events.length; i++) {
    const v = structuredClone(w), now = T1 + i * 900e3; v.ks.items.push(...checked(checkedIds.filter(id => !ksOf(v, id)))); edit(v, i);
    v.gatusAt = (to, s) => minutes(to, s, 0, (key, name, t) => (['comfyui', 'studio', 'outline', 'grafana'].includes(name) && minute((t - T1) / 60e3) ? '0' : '1'));
    r = await tick(v, { prs: [pr], doc: recoveryDoc, cfg: { ...cfg, ...cfg2 }, now, prev: r?.memory }); path.push(r.rec(pr).verdict); } return { path: path.join(), events: r.events.map(e => e.type).join(), rec: r.rec(pr) }; };
  const partsAi = { shared_outage: { ...rules.night.verify.shared_outage, shared_parts: ['kubernetes/main/apps/ai/**'] } };
  const calmed = await blips(partsAi, m => m === -20), sickOnce = await blips({}, m => m >= 10 && m <= 25, (v, i) => { if (i === 1) podsIn(v, 'ai', 'piper-')[0].status.containerStatuses[0].state = { waiting: { reason: 'CrashLoopBackOff' } }; });
  ok(calmed.path === 'cannot-tell,cannot-tell,verified' && calmed.events === 'recovery-verified', '1605 M1: the healthy recovery of a shared part waits for the other apps, then is verified', JSON.stringify(calmed));
  // the first merge, not the revert, is where an app must have worked before: here it is hours older (6 h instead of 24)
  const firstMerge = (Date.parse(views([pr])[0].mergedAt) - T1) / 60e3, stillRed = await blips({ shared_outage: { ...partsAi.shared_outage, green_before_merge_seconds: 21600 } }, m => m >= firstMerge + 5);
  ok(firstMerge < -370 && stillRed.path === Array(6).fill('cannot-tell').join() && !stillRed.events, '1605 h: the recovery of a shared part is not verified while the apps that the first merge broke are down', JSON.stringify([firstMerge, stillRed.path, stillRed.events]));
  ok(sickOnce.events === 'recovery-verified', '1605 M1: the recovery of an ordinary app that crash loops in an outage waits, then is verified', JSON.stringify(sickOnce));
  // story 1600: neither new answer excuses a recovery
  const mergedAt = Date.parse(d.merged_at ?? views([pr])[0].mergedAt);
  const stillSick = withOlder(structuredClone(w), 'ai/wyoming-protocol/piper', (k, j) => { k.status.history[0].firstReconciled = iso(mergedAt + 60e3); j.status.conditions[1].lastTransitionTime = iso(mergedAt + 50e3); });
  const sick = (await twice(stillSick, { prs: [pr], doc: recoveryDoc, cfg })).b;
  ok(factOf(sick.rec(pr), 'applied').class === 'not-applied' && !sick.events.some(e => e.type === 'recovery-verified'),
    '1600 a: a failure that began between the merge and its revert is not older for the recovery', sick.rec(pr)?.why);
  const file = views([pr])[0].files[0].path;
  const moved = later(structuredClone(w), { sha: '8'.repeat(40), at: iso(T1 - 30e3), subject: 'chore: piper 9.9.9', pr: 6001, files: [file],
    patches: { [file]: `@@ -1,3 +1,3 @@\n repository: rhasspy/wyoming-piper\n-tag: ${from}\n+tag: 9.9.9\n x: y` } });
  for (const pod of podsIn(moved, 'ai', 'piper-')) for (const c of pod.spec.containers) c.image = 'rhasspy/wyoming-piper:9.9.9';
  const over = (await twice(moved, { prs: [pr], doc: recoveryDoc, cfg })).b;
  ok(factOf(over.rec(pr), 'image').class === 'wrong-image' && over.rec(pr).verdict === 'failed' && !over.events.some(e => e.type === 'recovery-verified'),
    '1600 b: a recovery is never called replaced', over.rec(pr)?.why);
}

// ── 2. the real night of 2026-11-13 ──────────────────────────────────────────────
// OP1236 uses a synthetic pinned image and a durable pilot witness on the
// existing single-Deployment fixture. This does not nominate the recorded PR.
{
  const pr = 4869, cfg = { write_history_events: true };
  const doc = V.docOf(views([pr]), { repo: REPO, rules, at: iso(T1), actor: { kind: 'lane', login: null } });
  const c = V.candidatesOf(doc, { practice: false }).list[0];
  const w = world(), ns = 'media', name = 'seerr', uid = 'fixture-deployment';
  const leafInventory = ksOf(w, 'media/seerr').status.inventory;
  leafInventory.entries = leafInventory.entries.filter(e => /_(ConfigMap|HelmRelease)$/.test(e.id));
  const pod = podsIn(w, ns, `${name}-`)[0];
  const { repo } = V.parseImage(pod.spec.containers[0].image);
  const from = { tag: c.from, digest: `sha256:${'b'.repeat(64)}` }, to = { tag: c.to, digest: `sha256:${'a'.repeat(64)}` };
  pod.spec.containers[0].image = `${repo}:${to.tag}@${to.digest}`;
  pod.status.containerStatuses[0].imageID = `${repo}@${to.digest}`;
  const deployment = w.controllers.deployments.items.find(o => o.metadata.namespace === ns && o.metadata.name === name);
  deployment.metadata.uid = uid;
  const head = '3'.repeat(40), at = c.merged_at;
  doc.items[c.id].pilot = { pr, head, ks: `${ns}/${name}`, workload: { ns, name, uid }, image: { repo, from, to },
    app: { name, key: `internal_${name}`, sample_at: Date.parse(at) - 30e3 } };
  doc.meta.pilot = { pr, head, item: c.id, file: views([pr])[0].files[0].path, at, deadline: iso(Date.parse(at) + 420e3), state: 'merged', sha: c.merge_commit };
  const options = { prs: [pr], doc, cfg };
  const first = await tick(w, options);
  const pass = await tick(w, { ...options, now: T2, prev: first.memory });
  ok(first.events.length === 0 && factOf(first.rec(pr), 'app-check').result === 'unreadable' &&
    factOf(first.rec(pr), 'stable').result === 'waiting', 'pilot requires both a post-rollout app sample and a separate stable observation', first.rec(pr)?.why);
  ok(pass.rec(pr)?.verdict === 'verified' && pass.events.some(e => e.type === 'verified') &&
    ['source', 'applied', 'pilot-image', 'rollout', 'stable', 'app-check'].every(f => factOf(pass.rec(pr), f).result === 'pass'),
  'pilot verifies only with exact source/apply/image, stable rollout and the same passing app check', pass.rec(pr)?.why);
  for (const [description, mutate, expected] of [
    ['missing endpoint mapping', a => { ksOf(a, 'media/seerr').status.inventory.entries = ksOf(a, 'media/seerr').status.inventory.entries.filter(e => !e.id.includes('gatus-ep')); }, 'app-check'],
    ['unreadable app answer', a => { a.gatusUnreadable = true; }, 'app-check'],
    ['ambiguous app answer', a => { a.gatusDual = true; }, 'app-check'],
    ['changed app identity', a => { a.gatusWrongName = 'unrelated'; }, 'app-check'],
    ['sample at the rollout observation', a => { a.gatusAgeMs = T2 - T1; }, 'app-check'],
    ['wrong running digest', a => { podsIn(a, ns, `${name}-`)[0].status.containerStatuses[0].imageID = `${repo}@${from.digest}`; }, 'pilot-image'],
    ['another Deployment UID', a => { a.controllers.deployments.items.find(o => o.metadata.name === name).metadata.uid = 'different'; }, 'pilot'],
  ]) {
    const bad = structuredClone(w); mutate(bad);
    const r = await tick(bad, { ...options, now: T2, prev: first.memory });
    ok(!r.events.some(e => e.type === 'verified') && factOf(r.rec(pr), expected).result !== 'pass', `the pilot cannot verify with ${description}`, r.rec(pr)?.why);
  }
  const isolated = structuredClone(w);
  isolated.extraCommits = [{ sha: '4'.repeat(40), at: iso(T1 + 1000), subject: 'another change to this scope', pr: 9001,
    files: views([pr])[0].files.map(f => f.path) }];
  const mixed = await tick(isolated, { ...options, now: T2, prev: first.memory });
  ok(mixed.rec(pr)?.verdict === 'cannot-tell' && mixed.rec(pr)?.other_changes.changes.some(e => e.pr === 9001) &&
    !mixed.events.some(e => e.type === 'verified'), 'the pilot keeps the rollback isolation boundary even with every health fact green', mixed.rec(pr)?.why);
  const changedRollout = structuredClone(w);
  podsIn(changedRollout, ns, `${name}-`)[0].metadata.uid = 'replacement-pod';
  const repl = await tick(changedRollout, { ...options, now: T3, prev: pass.memory });
  ok(factOf(repl.rec(pr), 'app-check').result !== 'pass' && factOf(repl.rec(pr), 'stable').result === 'waiting' &&
    !repl.events.some(e => e.type === 'verified'), 'a replacement replica requires another soak and a sample after the new rollout observation', repl.rec(pr)?.why);
  const unready = structuredClone(w);
  const unhealthyPod = podsIn(unready, ns, `${name}-`)[0];
  unhealthyPod.status.conditions.find(c => c.type === 'Ready').status = 'False';
  unhealthyPod.status.containerStatuses[0].ready = false;
  unready.controllers.deployments.items.find(o => o.metadata.name === name).status.readyReplicas = 0;
  const degraded = await tick(unready, { ...options, now: T2, prev: first.memory });
  ok(factOf(degraded.rec(pr), 'stable').class === 'not-ready' && degraded.events.some(e => e.type === 'verification-failed'),
    'a previously Ready pilot replica losing readiness is a regression, even though the current rollout no longer passes', degraded.rec(pr)?.why);
  const failed = structuredClone(w); failed.gatusFailed = true;
  const down = await tick(failed, { ...options, now: T2, prev: first.memory });
  ok(down.events.some(e => e.type === 'verification-failed') && down.rec(pr)?.attribution === 'own-regression',
    'a fresh failed pilot check after a passing baseline produces the existing durable rollback debt', down.rec(pr)?.why);
  // OP1605: the installed pilot rule stays as it is: beside a shared outage it still fails on one read, and asks nothing more
  const outage = structuredClone(failed); outage.ks.items.push(...checked(checkedIds.filter(id => !ksOf(outage, id)))); outage.gatusRequests = [];
  const same = await tick(outage, { ...options, now: T2, prev: first.memory });
  ok(JSON.stringify([same.rec(pr), same.events.map(e => [e.type, e.class])]) === JSON.stringify([down.rec(pr), down.events.map(e => [e.type, e.class])]) && outage.gatusRequests.length === 2,
    '1605: the pilot answers the same with every other app down', same.rec(pr)?.why);
  // OP1631: nor does it look for workloads an operator made, here one with the pilot's own image and no pod Ready
  const operated = structuredClone(w), thing = { kind: 'StatefulSet', metadata: { name: `${name}-made`, namespace: ns, generation: 2, ownerReferences: [{ apiVersion: 'x.example.org/v1', kind: 'Thing', name, controller: true }] }, spec: { replicas: 3 }, status: { observedGeneration: 1 } };
  ksOf(operated, 'media/seerr').status.inventory.entries.push({ id: `${ns}_${name}_x.example.org_Thing`, v: 'v1' }); operated.controllers.statefulsets.items.push(thing);
  const alone = await tick(operated, { ...options, now: T2, prev: first.memory });
  ok(JSON.stringify([alone.rec(pr), alone.events]) === JSON.stringify([pass.rec(pr), pass.events]), '1631: the pilot answers the same beside a workload that an operator made for its target', alone.rec(pr)?.why);
  // OP1601: the pilot does not read the map: neither other names nor "off" loosens or moves its one check
  for (const [what, entry] of [['other names', { names: ['seerr', 'seerr-extra'] }], ['its check switched off', { names: ['seerr'], off: ['seerr'] }], ['an invalid map', 'no object']]) {
    const mapped = { ...options, cfg: { ...cfg, gatus_endpoints: { 'media/seerr-gatus-ep': entry } } };
    const good = await tick(w, { ...mapped, now: T2, prev: first.memory }), bad = await tick(failed, { ...mapped, now: T2, prev: first.memory });
    ok(good.rec(pr)?.verdict === 'verified' && factOf(good.rec(pr), 'app-check').detail === factOf(pass.rec(pr), 'app-check').detail && bad.events.some(e => e.type === 'verification-failed'),
      `1601: ${what} in the map changes nothing for the pilot`, good.rec(pr)?.why);
  }
}

const real = await twice(world());
{
  const { a, b } = real;
  for (const n of [4869, 4870, 4873, 4874]) {
    ok(a.rec(n)?.verdict === ([4869, 4873].includes(n) ? 'cannot-tell' : 'not-yet') && factOf(a.rec(n), 'stable').result === 'waiting', `real #${n}: first tick records rollout and waits for stability; a mapped endpoint also needs a newer sample`, JSON.stringify(a.rec(n)?.why));
    ok(b.rec(n)?.verdict === 'verified', `real #${n}: verified on the second tick, 900 s later`, b.rec(n)?.why);
    ok(['source', 'applied', 'helmreleases', 'pods', 'alerts', 'image', 'rollout', 'app-check', 'stable'].every(x => ['pass', 'not-applicable'].includes(factOf(b.rec(n), x).result)), `real #${n}: every fact has its own passing result`);
    ok(b.rec(n)?.practice === true && (b.rec(n).would_write || []).map(e => `${e.type}:${e.legal}`).join() === 'verified:true', `real #${n}: practice; would write verified (legal on someone else's merge), not written`);
  }
  ok(b.rec(4871)?.verdict === 'verified' && factOf(b.rec(4871), 'source').result === 'not-applicable' && a.rec(4871)?.verdict === 'verified', 'real #4871 (a GitHub Action): no cluster effect, nothing to verify');
  ok(/HelmRelease network\/traefik-external runs chart traefik 42\.4\.0/.test(factOf(b.rec(4873), 'image').detail), 'real #4873: the chart update is read from the HelmRelease\'s last release (traefik 42.4.0)');
  ok(/4 container\(s\).*cloudflared 2026\.11\.0/.test(factOf(b.rec(4874), 'image').detail), 'real #4874: four containers run cloudflared 2026.11.0');
  ok(/rhasspy\/wyoming-piper 2\.5\.3/.test(factOf(b.rec(4870), 'image').detail) && b.rec(4870).updated.some(x => /Deployment\/ai\/piper\/app/.test(x)), 'real #4870: piper runs 2.5.3; the update\'s container is piper/app');
  const oc = b.rec(4874).other_changes;
  ok(oc.complete && oc.changes.length === 1 && oc.changes[0].pr === 4873 && /chain network\/traefik-external/.test(oc.changes[0].parts.join()), 'real #4874: one other change, #4873 on its chain (traefik-external); the pass stands', JSON.stringify(oc));
  ok(b.rec(4869).other_changes.complete && b.rec(4869).other_changes.changes.length === 0, 'real #4869: no other change reached seerr, its chain or a cluster-wide part');
  const DNS_ONLY = 'not checked: only asks DNS (traefik-external-dashboard, traefik-internal-dashboard)';
  ok(factOf(b.rec(4873), 'app-check').result === 'not-applicable' && factOf(b.rec(4873), 'app-check').detail === DNS_ONLY && b.rec(4873).why === `every fact passed (or does not apply); ${DNS_ONLY}` && new RegExp(`#4873 .*VERIFIED; ${DNS_ONLY.replace(/[()]/g, '\\$&')} at `).test(b.table), 'real #4873 (Traefik): verified on its other facts; its two DNS checks are named as not checked, never as passed (OP1601)', b.rec(4873)?.why);
  for (const [what, bad] of [['fails', { gatusFailed: ['traefik-external-dashboard'] }], ['fails and failed before', { gatusFailed: ['traefik-external-dashboard'], gatusBeforeFailed: ['traefik-external-dashboard'] }], ['has no series', { gatusGoneKeys: ['internal_traefik-external-dashboard'] }]]) {
    const t = (await thrice(Object.assign(world(), bad), { prs: [4873], own: true, cfg: { write_history_events: true } })).c, app = factOf(t.rec(4873), 'app-check');
    ok(t.rec(4873).verdict === 'cannot-tell' && !t.events.length && app.result === 'unreadable' && app.detail.startsWith('no proof: only asks DNS (traefik-external-dashboard, traefik-internal-dashboard); cannot tell: Gatus ') && !/passed/.test(app.detail), `real #4873 (Traefik): one DNS check ${what}: cannot tell, never failed (third tick)`, t.rec(4873).why);
  }
  ok(b.summary.events_for_history === 0 && b.events.length === 0 && b.summary.practice_events_not_written === 5, 'real: no event for the history; five practice events not written', JSON.stringify(b.summary));
  ok(a.calls.every(c => /^(gh (api|pr view)|kubectl get) /.test(c)), 'real: every command was a read (gh api GET, kubectl get)');
  ok(b.summary.reads.commands <= 40 && b.summary.reads.github <= 12, `real: ${b.summary.reads.commands} reads (${b.summary.reads.github} GitHub) for five merges`);
  ok(/#4874 .* VERIFIED/.test(b.table) && /other changes: [0-9a-f]{8} #4873/.test(b.table) && /would write \(not written: practice\): verified merged_unverified->done/.test(b.table), 'real: the morning view names each verdict, fact and other change');
  ok(/open: not-yet since .*judged on 1 tick\(s\) over 1 night\(s\).*pods recorded at/.test(a.table), 'real: the morning view says what an open verdict waits for, since when and over how many nights');
}

// ── story 755: the app check, sample times and positive attribution ─────────────────
{
  const passed = real.b.rec(4869), first = real.a.rec(4869);
  ok(factOf(first, 'app-check').result === 'unreadable' && /no sample newer than rollout completion/.test(factOf(first, 'app-check').detail), '755: a scrape before the first observed completion is cannot tell, even queried after the merge');
  ok(factOf(passed, 'app-check').result === 'pass' && /passed at sample/.test(factOf(passed, 'app-check').detail) && passed.verdict === 'verified', '755: a passing sample after the rollout counts toward verified');
  ok(factOf(real.b.rec(4870), 'app-check').result === 'not-applicable' && /not applicable.*no endpoint/.test(factOf(real.b.rec(4870), 'app-check').detail), '755: an app without an endpoint is not applicable in words');
  const bad = world(); bad.gatusFailed = true; bad.gatusRequests = [];
  const own = await thrice(bad, { prs: [4869], own: true, cfg: { write_history_events: true } });
  const r = own.c.rec(4869);
  ok(own.b.rec(4869).verdict === 'not-yet' && factOf(own.b.rec(4869), 'app-check').result === 'waiting' && !own.b.events.length, '1601: the first read of a failing check is not yet: no event', own.b.rec(4869).why);
  ok(factOf(r, 'app-check').result === 'fail' && r.verdict === 'failed' && r.attribution === 'own-regression' && own.c.events.some(e => e.type === 'verification-failed'), '755: Gatus failure after rollout, on two reads, passing before merge and no other change gives the existing revert decision', r.why);
  ok(bad.gatusRequests.some(x => x.at === Date.parse(views([4869])[0].mergedAt) - 1), '755: the success baseline is read before the update timestamp, not before the current query');
  for (const [field, value, reason] of [['gatusUnreadable', true, 'unreadable Prometheus answer'], ['gatusEmpty', true, 'missing series'], ['gatusDuplicate', true, 'ambiguous series'], ['gatusWrongName', 'guessing-is-not-a-map', 'wrong name'], ['gatusAgeMs', 301000, 'stale stored sample'], ['gatusAgeMs', -1000, 'future sample']]) {
    const w = world(); w[field] = value;
    const result = (await twice(w, { prs: [4869], own: true })).b.rec(4869);
    ok(result.verdict === 'cannot-tell' && factOf(result, 'app-check').result === 'unreadable', `755: ${reason} is cannot tell, never a pass`, result.why);
  }
  // Fix round F1: a dropped inventory entry cannot remove the required app check.
  for (const broken of ['unparseable-inventory-entry', 'media_seerr_ConfigMap', null, 'media___']) {
    const partial = world(); partial.gatusUnreadable = true;
    ksOf(partial, 'media/seerr').status.inventory.entries.find(e => /seerr-gatus-ep/.test(e.id)).id = broken;
    const result = (await twice(partial, { prs: [4869] })).b.rec(4869);
    ok(result.verdict === 'cannot-tell' && factOf(result, 'app-check').result === 'unreadable' && /inventory of Kustomization media\/seerr/.test(factOf(result, 'app-check').detail), `755 F1: malformed inventory ${JSON.stringify(broken)} cannot become not applicable or verified`, result.why);
  }
  const extraBroken = world(); ksOf(extraBroken, 'media/seerr').status.inventory.entries.push({ id: 'unparseable-inventory-entry' });
  const partialMapped = (await twice(extraBroken, { prs: [4869] })).b.rec(4869);
  ok(partialMapped.verdict === 'cannot-tell' && factOf(partialMapped, 'app-check').result === 'unreadable', '755 F1: even a passing mapped endpoint cannot clear another unreadable owned inventory entry');

  const underscored = { metadata: { namespace: 'media', name: 'seerr' }, status: { inventory: { entries: [{ id: 'media_seerr_gatus_ep__ConfigMap' }] } } };
  const underscoredScope = { own: ['media/seerr'] }, underscoredKs = { items: [underscored] };
  const underscoredMapping = V.gatusEndpoints(underscoredScope, underscoredKs);
  const underscoredCheck = await V.factAppCheck(underscoredScope, {}, { ks: underscoredKs, cfg: V.verifyConfig(rules) }, null);
  ok(JSON.stringify(V.inventoryOf(underscored)) === JSON.stringify([{ ns: 'media', name: 'seerr_gatus_ep', group: '', kind: 'ConfigMap' }])
    && underscoredMapping.names.length === 0 && underscoredMapping.unread.length === 0
    && underscoredCheck.result === 'not-applicable' && /no endpoint/.test(underscoredCheck.detail), '755 F4: single underscores in a readable name do not make an endpoint; no Gatus ConfigMap is not applicable');

  // F4: Flux transcodes colons in RBAC names as double underscores.
  const kyvernoId = '_kyverno__reports-controller__rbac-read_rbac.authorization.k8s.io_ClusterRole';
  const kyverno = { metadata: { namespace: 'kyverno', name: 'kyverno' }, status: { inventory: { entries: [{ id: kyvernoId }] } } };
  ok(JSON.stringify(V.inventoryOf(kyverno)) === JSON.stringify([{ ns: '', name: 'kyverno:reports-controller:rbac-read', group: 'rbac.authorization.k8s.io', kind: 'ClusterRole' }]), '755 F4: the live kyverno inventory ID decodes both colons and its empty namespace');
  const kyvernoScope = { own: ['kyverno/kyverno'] }, kyvernoKs = { items: [kyverno] };
  const kyvernoCheck = await V.factAppCheck(kyvernoScope, {}, { ks: kyvernoKs, cfg: V.verifyConfig(rules) }, null);
  ok(kyvernoCheck.result === 'not-applicable' && /no endpoint/.test(kyvernoCheck.detail), '755 F4: kyverno with the colon-bearing role and no Gatus ConfigMap is not applicable');
  kyverno.status.inventory.entries.push({ id: 'kyverno_kyverno-gatus-ep__ConfigMap' });
  const kyvernoMapping = V.gatusEndpoints(kyvernoScope, kyvernoKs);
  ok(kyvernoMapping.names.join() === 'kyverno' && kyvernoMapping.unread.length === 0, '755 F4: the same colon-bearing inventory with a Gatus ConfigMap maps its endpoint');

  // Fix round F3: internal and external are distinct checks for the same endpoint.
  const dual = world(); dual.gatusDual = true;
  const dualPass = (await twice(dual, { prs: [4869] })).b.rec(4869);
  ok(dualPass.verdict === 'verified' && factOf(dualPass, 'app-check').result === 'pass' && /internal_seerr passed/.test(factOf(dualPass, 'app-check').detail) && /external_seerr passed/.test(factOf(dualPass, 'app-check').detail), '755 F3: both matching series pass after rollout and verify the app');
  const dualFail = world(); dualFail.gatusDual = true; dualFail.gatusExternalFailed = true;
  const dualOwn = (await thrice(dualFail, { prs: [4869], own: true, cfg: { write_history_events: true } })).c;
  ok(dualOwn.rec(4869).verdict === 'failed' && dualOwn.rec(4869).attribution === 'own-regression' && /external_seerr failed/.test(factOf(dualOwn.rec(4869), 'app-check').detail) && dualOwn.events.some(e => e.type === 'verification-failed'), '755 F3: one failing series with its own passing baseline uses the existing revert decision');
  const dualStale = world(); dualStale.gatusDual = true; dualStale.gatusExternalAgeMs = 301000;
  const staleDual = (await twice(dualStale, { prs: [4869] })).b.rec(4869);
  ok(staleDual.verdict === 'cannot-tell' && factOf(staleDual, 'app-check').result === 'unreadable' && /external_seerr has no sample newer/.test(factOf(staleDual, 'app-check').detail), '755 F3: one stale series makes the whole check cannot tell with that series named');
  const dualNoBaseline = structuredClone(dualFail); dualNoBaseline.gatusExternalBeforeFailed = true;
  const notOwn = (await thrice(dualNoBaseline, { prs: [4869], own: true, cfg: { write_history_events: true } })).c;
  ok(notOwn.rec(4869).verdict === 'cannot-tell' && /external_seerr failed.*no unambiguous passing sample before/.test(factOf(notOwn.rec(4869), 'app-check').detail) && !notOwn.events.some(e => e.type === 'verification-failed'), '755 F3: another series passing before the update cannot supply the failing series baseline');
  const mixed = structuredClone(dualStale); mixed.gatusFailed = true;
  const mixedResult = (await thrice(mixed, { prs: [4869], own: true, cfg: { write_history_events: true } })).c;
  ok(mixedResult.rec(4869).verdict === 'cannot-tell' && factOf(mixedResult.rec(4869), 'app-check').result === 'unreadable' && /external_seerr has no sample newer/.test(factOf(mixedResult.rec(4869), 'app-check').detail) && !mixedResult.events.some(e => e.type === 'verification-failed'), '755 F3: an unreadable series keeps the aggregate cannot tell even beside a provable failure');
  const dualOther = structuredClone(dualFail);
  dualOther.extraCommits = [{ sha: 'd'.repeat(40), at: iso(T1 - 1000), subject: 'another change to seerr', pr: 9999, files: ['kubernetes/main/apps/media/seerr/app/helmrelease.yaml'] }];
  const dualShared = (await thrice(dualOther, { prs: [4869], own: true, cfg: { write_history_events: true } })).c;
  ok(dualShared.rec(4869).verdict === 'failed' && dualShared.rec(4869).attribution === 'cannot-tell-which-change' && !dualShared.events.some(e => e.type === 'verification-failed'), '755 F3: a second change still prevents attributing the failing series to this update');

  const already = world(); already.gatusFailed = true; already.gatusBeforeFailed = true;
  const unproven = (await thrice(already, { prs: [4869], own: true, cfg: { write_history_events: true } })).c;
  ok(unproven.rec(4869).verdict === 'cannot-tell' && !unproven.events.some(e => e.type === 'verification-failed') && /no unambiguous passing sample before/.test(factOf(unproven.rec(4869), 'app-check').detail), '755: an endpoint already failing before the update cannot trigger a revert');
  const other = world(); other.gatusFailed = true;
  other.extraCommits = [{ sha: 'd'.repeat(40), at: iso(T1 - 1000), subject: 'another change to seerr', pr: 9999, files: ['kubernetes/main/apps/media/seerr/app/helmrelease.yaml'] }];
  const shared = (await thrice(other, { prs: [4869], own: true, cfg: { write_history_events: true } })).c;
  ok(shared.rec(4869).verdict === 'failed' && shared.rec(4869).attribution === 'cannot-tell-which-change' && !shared.events.some(e => e.type === 'verification-failed'), '755: another change reaching the app prevents own-regression and its revert event');
  const at = T2, sample = { status: 'success', data: { resultType: 'vector', result: [{ metric: { group: 'internal', name: 'seerr', key: 'internal_seerr' }, value: [at / 1000, '1'] }] } };
  ok(V.gatusSamples(sample, at, 300) === null, '755: instant-vector evaluation timestamps cannot prove sample freshness');
  for (const value of [59, 1801, 300.5, '300', null]) ok(!V.verifyConfig(vrules({ gatus_sample_max_age_seconds: value })).ok, `755: sample max age ${value} outside validated integer range blocks config`);
  ok(V.verifyConfig(vrules({ gatus_sample_max_age_seconds: 60 })).ok && V.verifyConfig(vrules({ gatus_sample_max_age_seconds: 1800 })).ok, '755: sample age setting accepts both range boundaries');
  const rename = world();
  ksOf(rename, 'media/seerr').status.inventory.entries.find(e => /seerr-gatus-ep/.test(e.id)).id = 'media_custom-endpoint-gatus-ep__ConfigMap';
  const renamed = (await twice(rename, { prs: [4869] })).b.rec(4869);
  ok(renamed.verdict === 'verified' && /internal_custom-endpoint/.test(factOf(renamed, 'app-check').detail), '755: endpoint comes from the ConfigMap inventory, not the app or HelmRelease name');
  const zero = world();
  for (const list of Object.values(zero.controllers)) for (const c of list.items.filter(c => c.metadata.namespace === 'network')) {
    c.spec.replicas = 0;
    Object.assign(c.status, { replicas: 0, updatedReplicas: 0, readyReplicas: 0, availableReplicas: 0, desiredNumberScheduled: 0, currentNumberScheduled: 0, updatedNumberScheduled: 0, numberReady: 0, numberAvailable: 0 });
  }
  zero.pods.network.pods.items = [];
  const zr = await twice(zero, { prs: [4873], cfg: NAME_RULE });
  ok(/#4873 .*no pod ran/.test(zr.b.table) && zr.b.rec(4873).verdict === 'verified' && factOf(zr.b.rec(4873), 'app-check').result === 'pass', '755: all controllers at zero say no pod ran on the verdict line; a passing endpoint decides the app check', zr.b.table);
  zero.gatusFailed = true;
  const zfail = (await thrice(zero, { prs: [4873], own: true, cfg: { ...NAME_RULE, write_history_events: true } })).c;
  ok(zfail.rec(4873).verdict === 'failed' && /no pod ran/.test(zfail.table) && factOf(zfail.rec(4873), 'app-check').result === 'fail', '755: with no pod run a failing endpoint still fails the chart update');
  ok(/Deployment\/media\/seerr.*replicas 1\/1.*updatedReplicas 1\/1.*all Ready \([^)]*seerr/.test(factOf(passed, 'rollout').detail), '755: rollout pass names the controller, namespace, name, counts and pods', factOf(passed, 'rollout').detail);
  // Equality is not after; a corrupt old memory cannot remove the time boundary.
  const scope = { own: ['media/seerr'] }, change = { merged_at: views([4869])[0].mergedAt };
  const matrixAt = t => ({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { group: 'internal', name: 'seerr', key: 'internal_seerr' }, values: [[t / 1000, '1']] }] } });
  const directCtx = { ks: world().ks, now: T1, cfg: V.verifyConfig(rules), gatus: async () => matrixAt(T1) };
  ok((await V.factAppCheck(scope, change, directCtx, { at: iso(T1) })).result === 'unreadable', '755: a sample exactly at completion is not newer than completion');
  ok((await V.factAppCheck(scope, change, directCtx, { at: 'unreadable' })).result === 'unreadable', '755: an unreadable completion timestamp cannot pass');
  const remembered = JSON.parse(real.a.memory), item = Object.values(remembered.items).find(x => x.pr === 4869);
  item.mem.app_rollout.at = 'unreadable';
  const corrupt = await tick(world(), { prs: [4869], now: T2, prev: JSON.stringify(remembered), doc: real.a.doc });
  ok(corrupt.rec(4869).verdict === 'cannot-tell' && corrupt.rec(4869).mem.app_rollout.at === iso(T2), '755: corrupt prior completion memory is observed again, not reused as a pass');
  const calls = real.b.calls.filter(c => /^kubectl get (deployments|statefulsets|daemonsets)\.apps/.test(c));
  ok(calls.length === 3 && calls.every(c => / -A /.test(c)), '755: standalone verification reads one shared cluster controller snapshot');
  const reuseWorld = world();
  const reused = await tick(reuseWorld, { prs: [4869], deps: { controllers: reuseWorld.controllers } });
  ok(reused.calls.every(c => !/^kubectl get (deployments|statefulsets|daemonsets)\.apps/.test(c)) && factOf(reused.rec(4869), 'rollout').result === 'pass', '755: a controller snapshot handed in by the tick is reused without another controller read');
}

// ── story 1601: the endpoint names an app declares ────────────────────────────────────
{
  const KEY = 'media/seerr-gatus-ep', pr = 4869, history = { write_history_events: true };
  // the second tick, or with o.third the third (a failure must be read twice)
  const judged = async (w, map, { third = false, ...o } = {}) => { const r = await (third ? thrice : twice)(w, { prs: [pr], own: true, cfg: { ...history, gatus_endpoints: map }, ...o }), b = r.c || r.b; return { rec: b.rec(pr), app: factOf(b.rec(pr), 'app-check'), events: b.events.map(e => e.type), table: b.table }; };
  const third = { third: true };
  const series = (...names) => Object.assign(world(), { gatusNames: names });
  const owns = (w, ...apps) => { ksOf(w, 'media/seerr').status.inventory.entries.push(...apps.map(a => ({ id: `media_${a}-gatus-ep__ConfigMap` }))); return w; };

  // the names differ
  const other = { [KEY]: { names: ['seerr-shell', 'seerr-upstream'] } };
  let r = await judged(series('seerr-shell', 'seerr-upstream'), other);
  ok(r.rec.verdict === 'verified' && r.app.result === 'pass' && /internal_seerr-shell passed.*internal_seerr-upstream passed/.test(r.app.detail), '1601: an app whose checks have other names is judged by every name it declares', r.rec.why);
  r = await judged(series('seerr-shell', 'seerr-upstream'), {});
  ok(r.rec.verdict === 'cannot-tell' && /Gatus seerr has no matching series/.test(r.app.detail), '1601: without an entry the name rule stands, and that app is cannot tell', r.rec.why);
  r = await judged(series('seerr-shell'), other);
  ok(r.rec.verdict === 'cannot-tell' && r.app.result === 'unreadable' && /seerr-upstream has no matching series/.test(r.app.detail) && !/seerr-shell/.test(r.app.detail), '1601: a declared, active name without a series is cannot tell, beside one that passes', r.rec.why);
  r = await judged(Object.assign(series('seerr-shell', 'seerr-upstream'), { gatusFailed: ['seerr-upstream'] }), other, third);
  ok(r.rec.verdict === 'failed' && r.rec.attribution === 'own-regression' && r.events.includes('verification-failed') && /internal_seerr-upstream failed/.test(r.app.detail), '1601: a declared name that fails after the update, and passed before it, fails the update', r.rec.why);
  // one more endpoint beside its own
  const extra = { [KEY]: { names: ['seerr', 'seerr-mcp'] } };
  r = await judged(Object.assign(series('seerr', 'seerr-mcp'), { gatusFailed: ['seerr-mcp'] }), extra, third);
  ok(r.rec.verdict === 'failed' && r.events.includes('verification-failed'), '1601: an extra endpoint counts', r.rec.why);
  r = await judged(Object.assign(series('seerr', 'seerr-mcp'), { gatusFailed: ['seerr-mcp'], gatusBeforeFailed: ['seerr-mcp'] }), extra, third);
  ok(r.rec.verdict === 'cannot-tell' && !r.events.includes('verification-failed') && /internal_seerr-mcp failed.*no unambiguous passing sample before/.test(r.app.detail), '1601: an extra endpoint that failed before the merge is cannot tell, never this update\'s fault', r.rec.why);

  // switched off in git
  const offMap = { [KEY]: { names: ['seerr'], off: ['seerr'] } };
  r = await judged(series(), offMap);
  ok(r.app.result === 'not-applicable' && r.app.detail === 'not checked: switched off in git (seerr)' && r.rec.verdict === 'verified', '1601: the only endpoint is switched off: said as not checked, never as passed; the other facts decide', JSON.stringify(r.app));
  r = await judged(Object.assign(series(), { gatusUnreadable: true }), offMap);
  ok(r.rec.verdict === 'cannot-tell' && r.app.result === 'unreadable', '1601: with Prometheus unreadable nobody knows whether a switched-off name has a series: cannot tell', r.rec.why);
  r = await judged(series('seerr'), offMap);
  ok(r.app.result === 'pass' && !/not checked/.test(r.app.detail), '1601: an "off" name with a live series is judged by it (passing)', JSON.stringify(r.app));
  r = await judged(Object.assign(series('seerr'), { gatusFailed: true }), offMap, third);
  ok(r.rec.verdict === 'failed' && r.events.includes('verification-failed'), '1601: an "off" name with a live series is judged by it (failing)', r.rec.why);
  // a target of several apps
  const mixedMap = { 'media/quiet-gatus-ep': { names: ['quiet'], off: ['quiet'] } };
  r = await judged(owns(series('seerr'), 'quiet'), mixedMap);
  ok(r.rec.verdict === 'verified' && r.app.result === 'pass' && /^not checked: switched off in git \(quiet\); Gatus internal_seerr passed/.test(r.app.detail), '1601: a mixed target is judged by its active checks, the unchecked app named first', JSON.stringify(r.app));
  r = await judged(owns(series('seerr'), 'quiet', 'lost'), mixedMap);
  ok(r.rec.verdict === 'cannot-tell' && /^not checked: switched off in git \(quiet\); cannot tell: Gatus lost has no matching series/.test(r.app.detail), '1601: a switched-off app does not excuse another one without a series', JSON.stringify(r.app));
  r = await judged(Object.assign(owns(series('seerr'), 'quiet'), { gatusFailed: ['seerr'] }), mixedMap, third);
  ok(r.rec.verdict === 'failed' && r.app.class === 'not-ready' && r.events.includes('verification-failed') && /^not checked: .*internal_seerr failed/.test(r.app.detail), '1601: a failing check in a mixed target still fails, with its class', JSON.stringify(r.app));

  // names that prove nothing about the app (`other`): DNS only, or another system's state (review H1, M1)
  const PROOF = 'no proof: checks another system (seerr-ha)', weak = { [KEY]: { names: ['seerr', 'seerr-ha'], other: { 'seerr-ha': 'another-system' } } };
  r = await judged(series('seerr', 'seerr-ha'), weak);
  ok(r.rec.verdict === 'verified' && r.app.detail.startsWith(`${PROOF}; Gatus internal_seerr passed`) && !/seerr-ha passed/.test(r.app.detail), '1601 H1: an other name that passes is named as no proof; the app\'s own check decides', JSON.stringify(r.app));
  for (const [what, w] of [['a new failure', { gatusFailed: ['seerr-ha'] }], ['a failure from before', { gatusFailed: ['seerr-ha'], gatusBeforeFailed: ['seerr-ha'] }], ['a series that is gone', { gatusGoneKeys: ['internal_seerr-ha'] }]]) {
    r = await judged(Object.assign(series('seerr', 'seerr-ha'), w), weak, third);
    ok(r.rec.verdict === 'cannot-tell' && r.app.result === 'unreadable' && !r.events.length && r.app.detail.startsWith(PROOF) && /cannot tell: Gatus (internal_)?seerr-ha/.test(r.app.detail), `1601 H1: ${what} of an other name is cannot tell, never failed (third tick)`, JSON.stringify(r.app));
  }
  r = await judged(Object.assign(series('seerr', 'seerr-ha'), { gatusFailed: ['seerr', 'seerr-ha'] }), weak, third);
  ok(r.rec.verdict === 'failed' && r.rec.attribution === 'own-regression' && r.events.includes('verification-failed') && /internal_seerr failed/.test(r.app.detail) && !/seerr-ha failed/.test(r.app.detail), '1601 H1: an other name that fails beside the app\'s own check does not hide the app\'s failure', JSON.stringify(r.app));
  // an app with only such names has no check of its own: like one without an endpoint, named and never passed
  for (const [why, said] of [['dns', 'only asks DNS'], ['another-system', 'checks another system']]) {
    const only = { [KEY]: { names: ['seerr'], other: { seerr: why } } }, NONE = `not checked: ${said} (seerr)`;
    r = await judged(series('seerr'), only);
    ok(r.rec.verdict === 'verified' && r.app.result === 'not-applicable' && r.app.detail === NONE && r.rec.why === `every fact passed (or does not apply); ${NONE}` && r.table.split('\n')[0].includes(`VERIFIED; ${NONE} at `), `1601 M1: an app with only a "${why}" check is judged on its other facts, and named as not checked`, JSON.stringify([r.app, r.rec.why]));
    for (const [what, w] of [['fails', { gatusFailed: true }], ['is gone', { gatusGoneKeys: ['internal_seerr'] }]]) {
      r = await judged(Object.assign(series('seerr'), w), only, third);
      ok(r.rec.verdict === 'cannot-tell' && r.app.result === 'unreadable' && !r.events.length && r.app.detail.startsWith(`no proof: ${said} (seerr); cannot tell: Gatus `), `1601 M1: when that "${why}" check ${what}, it is cannot tell`, JSON.stringify(r.app));
    }
  }
  const pair = { [KEY]: { names: ['seerr'], other: { seerr: 'dns' } }, 'media/quiet-gatus-ep': { names: ['quiet'], off: ['quiet'] } };
  r = await judged(owns(series('seerr'), 'quiet'), pair);
  ok(r.rec.verdict === 'verified' && r.app.result === 'not-applicable' && r.app.detail === 'not checked: switched off in git (quiet), only asks DNS (seerr)', '1601 M1: with only switched-off and no-proof names, each is named with its own reason', JSON.stringify(r.app));
  r = await judged(Object.assign(owns(series('seerr'), 'quiet'), { gatusFailed: ['seerr'] }), pair, third);
  ok(r.rec.verdict === 'cannot-tell' && !r.events.length && r.app.detail.startsWith('not checked: switched off in git (quiet); no proof: only asks DNS (seerr); cannot tell: Gatus internal_seerr failed'), '1601 M1: and one of them failing is cannot tell', JSON.stringify(r.app));
  r = await judged(Object.assign(series('seerr'), { gatusFailed: true }), { [KEY]: { names: ['seerr'], off: ['seerr'], other: { seerr: 'dns' } } }, third);
  ok(r.rec.verdict === 'cannot-tell' && !r.events.length, '1601 H1: an other name marked off that has a series all the same still never fails', JSON.stringify(r.app));

  // a series that existed before the update and is gone (review M2: sigoalumni's external check)
  const both = { gatusDual: true };
  r = await judged(Object.assign(world(), both, { gatusGoneKeys: ['external_seerr'] }), {});
  ok(r.rec.verdict === 'cannot-tell' && r.app.detail === 'cannot tell: Gatus external_seerr had a series before the update and has none now', '1601 M2: a check that vanished with the update is cannot tell, beside one that passes', JSON.stringify(r.app));
  r = await judged(Object.assign(world(), both, { gatusNewKeys: ['external_seerr'] }), {});
  ok(r.rec.verdict === 'verified' && /external_seerr passed/.test(r.app.detail), '1601 M2: a check that is new since the update is no gap', JSON.stringify(r.app));
  r = await judged(Object.assign(world(), { gatusBeforeUnreadable: true }), {});
  ok(r.rec.verdict === 'cannot-tell' && /samples from before the update unreadable/.test(r.app.detail), '1601 M2: with the samples from before unreadable nobody knows whether one vanished: cannot tell', JSON.stringify(r.app));

  // a failure counts on its second read, and only against a baseline that never failed (review M3)
  const at5 = (at, v) => ({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { group: 'internal', name: 'seerr', key: 'internal_seerr' }, values: v.map((x, i) => [(at - 100 - (v.length - 1 - i) * 60e3) / 1000, x]) }] } });
  const direct = (now, v, seen, before = ['1', '1', '1', '1', '1'], pilot = null) => { const next = {};
    return V.factAppCheck({ own: ['media/seerr'] }, { merged_at: views([pr])[0].mergedAt }, { ks: world().ks, now, cfg: V.verifyConfig(rules), gatus: async t => at5(t, t === now ? v : before) }, { at: iso(T1) }, pilot, seen, next).then(f => ({ f, next })); };
  const up = ['1', '1', '1', '1', '1'], down = ['1', '1', '1', '1', '0'], f1 = await direct(T2, down, {}), soon = await direct(T2 + 599e3, down, f1.next), f2 = await direct(T2 + 600e3, down, f1.next);
  ok(f1.f.result === 'waiting' && soon.f.result === 'waiting' && f2.f.result === 'fail' && f2.f.class === 'not-ready', '1601 M3: one failed sample, or two reads under 600 s apart, is not yet; a second read 600 s later fails', JSON.stringify([f1.f, soon.f, f2.f]));
  const well = await direct(T2 + 600e3, up, f1.next), again = await direct(T2 + 1200e3, down, well.next);
  ok(well.f.result === 'pass' && !Object.keys(well.next).length && again.f.result === 'waiting', '1601 M3: a pass between two failures starts the count again', JSON.stringify([well, again]));
  // the same over whole ticks: what the record keeps between them
  const bad = Object.assign(world(), { gatusFailed: true }), run = async steps => { let prev = null, doc, out = []; for (const [w, now] of steps) { const t = await tick(w, { prs: [pr], own: true, now, prev, doc }); prev = t.memory; doc = t.doc; out.push(factOf(t.rec(pr), 'app-check').result); } return out.join(); };
  const gap = await run([[world(), T1], [bad, T2], [Object.assign(world(), { gatusUnreadable: true }), T3], [bad, T3 + 900e3], [bad, T3 + 1800e3]]);
  ok(gap === 'unreadable,waiting,unreadable,waiting,fail', '1601: an unreadable tick between two failing reads starts the count again', gap);
  const nextNight = await run([[world(), T1], [bad, T2], [bad, T2 + 19 * 3600e3], [bad, T2 + 19 * 3600e3 + 900e3]]);
  ok(nextNight === 'unreadable,waiting,waiting,fail', '1601: failing reads of two nights do not count together, two of one night do', nextNight);
  r = await judged(Object.assign(world(), { gatusFailed: true, gatusFlapped: true }), {}, third);
  ok(r.rec.verdict === 'cannot-tell' && !r.events.length && /internal_seerr failed at .*but not every sample in the 300 s before the update passed/.test(r.app.detail), '1601 M3: a check that flapped before the update is cannot tell when it fails, also on the third tick', JSON.stringify(r.app));
  const leafOf = { app: { name: 'seerr', key: 'internal_seerr' } }, pilotAt = (v, before) => direct(T2, v, {}, before, leafOf);
  const flapped = await pilotAt(down, ['0', '1', '1', '1', '1']);
  ok(flapped.f.result === 'fail' && !Object.keys(flapped.next).length && flapped.f.detail === `Gatus internal_seerr failed at sample ${iso(T2 - 100)} after the rollout; it passed before the update at sample ${iso(Date.parse(views([pr])[0].mergedAt) - 101)}`, '1601 M3: the pilot fails on the first read, against its last sample before the merge, as before', JSON.stringify(flapped));

  // one unreadable check of a wide target does not hide a failing one (review M4)
  r = await judged(Object.assign(owns(series('seerr'), 'quiet', 'lost'), { gatusFailed: ['seerr'] }), mixedMap, third);
  ok(r.rec.verdict === 'cannot-tell' && !r.events.length && r.app.detail === 'not checked: switched off in git (quiet); failed after the update (internal_seerr); cannot tell: Gatus lost has no matching series (group/name/key); endpoint missing', '1601 M4: the result stays cannot tell, and the failing check is named before the unreadable one', JSON.stringify(r.app));

  // the unchecked app on the verdict line (review L1)
  const NOTE = 'not checked: switched off in git (seerr)';
  r = await judged(series(), offMap);
  ok(r.rec.why === `every fact passed (or does not apply); ${NOTE}` && r.table.split('\n')[0].includes(`VERIFIED; ${NOTE} at `), '1601 L1: verified says on its line which app was not checked', r.rec.why);
  r = await judged(owns(series('seerr'), 'quiet', 'lost'), mixedMap);
  ok(r.rec.why.split('not checked:').length === 2, '1601 L1: a reason that already holds it does not say it twice', r.rec.why);
  ok((await judged(series('seerr'), {})).rec.not_checked === undefined && (await judged(series('seerr'), {})).rec.why === 'every fact passed (or does not apply)', '1601 L1: nothing is added when every check was read');

  // the map's shape: anything else is cannot tell, for every app
  ok(V.gatusMapWhy(rules.night.verify.gatus_endpoints) === null && V.gatusMapWhy({}) === null, '1601: git ships a valid map, and an empty one is valid', V.gatusMapWhy(rules.night.verify.gatus_endpoints));
  const e = v => ({ [KEY]: v });
  for (const map of [null, undefined, [], 'x', { seerr: { names: ['seerr'] } }, { 'media/seerr': { names: ['seerr'] } }, { 'a/b/seerr-gatus-ep': { names: ['seerr'] } }, e(null), e(['seerr']), e({}), e({ names: [] }), e({ names: 'seerr' }), e({ names: ['Seerr'] }), e({ names: [5] }), e({ names: ['seerr', 'seerr'] }),
    e({ names: ['seerr'], off: 'seerr' }), e({ names: ['seerr'], off: null }), e({ names: ['seerr'], off: ['other'] }), e({ names: ['seerr'], disabled: ['seerr'] }), e({ names: ['seerr'], other: 'seerr' }), e({ names: ['seerr'], other: ['seerr'] }),
    e({ names: ['seerr'], other: { 'seerr-ha': 'dns' } }), e({ names: ['seerr'], other: { seerr: 'no reason' } }), e({ names: ['seerr'], other: { seerr: 'constructor' } }), e({ names: ['seerr'], other: { seerr: ['dns'] } })]) {
    ok(typeof V.gatusMapWhy(map) === 'string', `1601: map ${JSON.stringify(map)} is refused`);
  }
  const broken = (await twice(world(), { prs: [4869, 4870], cfg: { gatus_endpoints: e({ names: [] }) } })).b;
  for (const n of [4869, 4870]) ok(broken.rec(n).verdict === 'cannot-tell' && /gatus_endpoints in upgrade-rules\.json is invalid: media\/seerr-gatus-ep has no list/.test(factOf(broken.rec(n), 'app-check').detail), `1601: an invalid map is cannot tell, never "no check" (#${n})`, broken.rec(n).why);

  // the replay of 2026-12-30: every definition and series, with git's map and without an entry
  const items = checked(checkedIds);
  const change = { merged_at: iso(T1 - 60e3) };
  const rows = (at, skip) => ({ status: 'success', data: { resultType: 'matrix', result: fg.series.filter(([, n]) => n !== skip).map(([group, name]) => ({ metric: { group, name, key: `${group}_${name}` }, values: [[(at - 100) / 1000, '1']] })) } });
  const replay = (own, map, skip = null) => V.factAppCheck({ own }, change, { ks: { items }, now: T2, cfg: { ...V.verifyConfig(rules), gatus_endpoints: map }, gatus: async at => rows(at, skip) }, { at: iso(T1) });
  const map = rules.night.verify.gatus_endpoints, changed = [], more = [];
  for (const id of items.map(L.ksId)) {
    const was = await replay([id], {}), is = await replay([id], map);
    if (was.result !== is.result) changed.push(`${id}: ${was.result} -> ${is.result}`);
    else if (was.detail !== is.detail) more.push(id);
    const defs = fg.definitions.filter(d => d.ks === id), listed = why => is.detail.split(`${why} (`)[1]?.split(')')[0].split(', ') || [];
    const off = defs.flatMap(d => d.off || []), dns = defs.filter(d => d.dns).flatMap(d => d.names), system = defs.flatMap(d => d.names).filter(n => n === 'panel-gateway-upstream');
    ok(defs.flatMap(d => d.names).every(n => listed('switched off in git').includes(n) === off.includes(n) && listed('only asks DNS').includes(n) === dns.includes(n) && listed('checks another system').includes(n) === system.includes(n)
      && is.detail.includes(`_${n} passed`) === ![...off, ...dns, ...system].includes(n)), `1601 replay: ${id} names every declared endpoint: as passed, or with the reason why it is no check`, is.detail);
    for (const n of defs.flatMap(d => d.names).filter(n => !off.includes(n))) ok((await replay([id], map, n)).result === 'unreadable', `1601 replay: ${id} without the series of ${n} is cannot tell`);
  }
  ok(fg.definitions.length === 61 && JSON.stringify(changed) === JSON.stringify(['ai/ollama-prime: unreadable -> not-applicable', 'home-automation/panel-gateway: unreadable -> pass', 'network/traefik-ingress: pass -> not-applicable', 'rook-ceph/rook-ceph-cluster: unreadable -> not-applicable']), '1601 replay: of 61 definitions exactly four answers change', JSON.stringify(changed));
  ok(JSON.stringify(more) === JSON.stringify(['frontend/cigar-journal', 'frontend/haynesnetwork', 'frontend/panel-trial', 'frontend/wowforever', 'observability/kube-prometheus-stack']), '1601 replay: four apps keep their pass and read their extra endpoints too; one keeps it and names what proves nothing', JSON.stringify(more));
  const wide = [...new Set(fg.definitions.filter(d => d.app_template).map(d => d.ks))], was = await replay(wide, {}), is = await replay(wide, map);
  ok(was.result === 'unreadable' && /ollama-prime has no matching.*panel-gateway has no matching/.test(was.detail), '1601 replay: app-template was cannot tell for two apps', was.detail);
  ok(is.result === 'pass' && is.detail.startsWith('not checked: switched off in git (ollama-prime); no proof: checks another system (panel-gateway-upstream); ') && is.detail.length === 900, '1601 replay: app-template passes on the other apps, and names the unchecked one before the cut at 900 characters', is.detail.slice(0, 200));
  const rook = ['rook-ceph/rook-ceph-cluster'], fine = await replay(rook, map), red = await V.factAppCheck({ own: rook }, change, { ks: { items }, now: T2, cfg: { ...V.verifyConfig(rules), gatus_endpoints: map },
    gatus: async at => { const a = rows(at); if (at === T2) a.data.result.find(x => x.metric.name === 'rook').values[0][1] = '0'; return a; } }, { at: iso(T1) });
  ok(fine.result === 'not-applicable' && fine.detail === 'not checked: only asks DNS (rgw, rook)' && fine.not_checked === fine.detail, '1601 replay: the rook-ceph cluster has only DNS checks: not checked, both named', JSON.stringify(fine));
  ok(red.result === 'unreadable' && /^no proof: only asks DNS \(rgw, rook\); cannot tell: Gatus internal_rook failed/.test(red.detail), '1601 replay: when one of them fails, the rook-ceph cluster is cannot tell', JSON.stringify(red));
  // M4 on the widest target: every series but plex's is gone, and plex fails
  const lone = (at, ok) => ({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { group: 'external', name: 'plex', key: 'external_plex' }, values: [[(at - 100) / 1000, ok ? '1' : '0']] }] } });
  const m4 = await V.factAppCheck({ own: wide }, change, { ks: { items }, now: T2, cfg: { ...V.verifyConfig(rules), gatus_endpoints: map }, gatus: async at => lone(at, at < T1) }, { at: iso(T1) });
  ok(m4.result === 'unreadable' && m4.detail.length === 900 && m4.detail.includes('; failed after the update (external_plex); cannot tell: '), '1601 replay M4: app-template names the failing check before the cut', m4.detail.slice(0, 260));
}

// ── 3. the failure modes (practice: failed; the lane's own merge: a revert decision) ───────
// secondTick: it fails on the second read; thirdTick: mutateSecond comes after the soak began, and is read twice
async function failure(name, n, mutate, cls, { secondTick = false, thirdTick = false, mutateSecond = () => {} } = {}) {
  const times = [T1, T2, T3].slice(0, thirdTick ? 3 : secondTick ? 2 : 1);
  const play = async o => {
    const w = world(); mutate?.(w); const w2 = structuredClone(w); mutateSecond(w2);
    let r, open = true;
    for (const now of times) { open &&= r?.rec(n).verdict !== 'failed' && !r?.events.length; r = await tick(now === T1 ? w : w2, { prs: [n], ...o, now, prev: r?.memory, doc: r?.doc }); }
    return { r, open };
  };
  const { r, open } = await play({}), rec = r.rec(n);
  ok(open && rec?.verdict === 'failed' && rec.failing?.some(f => f.class === cls), `${name}: #${n} fails with ${cls}`, rec?.why);
  // the same facts on the lane's own merge, with the history events on: a revert decision
  const own = await play({ own: true, cfg: { write_history_events: true } }), evs = own.r.events;
  const p = planWith(own.r.doc, evs, iso(times.at(-1)));
  ok(own.open && evs.length === 1 && evs[0].type === 'verification-failed' && evs[0].class === cls && p.ok && p.events.length === 1 && stateOf(p.doc, evs[0].item_id) === 'failed',
    `${name}: on the lane's own merge it writes verification-failed (${cls}), and the item is failed (a revert is owed)`, JSON.stringify(evs.map(e => [e.type, e.class])) + ' ' + JSON.stringify(p.notes?.unrecorded));
  return rec;
}
const piperKs = w => ksOf(w, 'ai/piper');
await failure('not applied, on two reads 900 s apart (N2)', 4870, w => { const k = piperKs(w); k.status.lastAppliedRevision = `main@sha1:${sha(4869)}`; k.status.lastAttemptedRevision = w.source.status.artifact.revision; k.status.conditions = [{ type: 'Ready', status: 'False', reason: 'BuildFailed' }]; }, 'not-applied', { secondTick: true });
await failure('a HelmRelease failing on two reads 900 s apart (M4)', 4870, w => { hrOf(w, 'ai/piper').status.conditions = [{ type: 'Ready', status: 'False', reason: 'UpgradeFailed' }, { type: 'Stalled', status: 'True', reason: 'RetriesExceeded' }]; }, 'not-applied', { secondTick: true });
await failure('not Ready (Kustomization health), on two reads 900 s apart (N2)', 4869, w => { ksOf(w, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'False', reason: 'HealthCheckFailed' }]; }, 'not-ready', { secondTick: true });
{
  const wk = world(); ksOf(wk, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'False', reason: 'HealthCheckFailed' }];
  const rk = await tick(wk, { prs: [4869] });
  ok(rk.rec(4869).verdict === 'not-yet' && /media\/seerr applied .* and is failing.*since .*fails if it still holds 600 s after that/.test(factOf(rk.rec(4869), 'applied').detail), 'N2: a failing Kustomization on one read is not yet, saying since when', rk.rec(4869).why);
}
await failure('wrong image', 4869, w => { for (const p of podsIn(w, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1'; }, 'wrong-image');
await failure('restart growth of the update\'s container', 4870, null, 'restart-growth', { thirdTick: true, mutateSecond: w => { podsIn(w, 'ai', 'piper-')[0].status.containerStatuses[0].restartCount += 1; } });
await failure('the update\'s container not Ready on the later tick, its node Ready', 4870, w => placePods(w, 'ai', 'piper-'), 'not-ready', { thirdTick: true, mutateSecond: w => { const p = podsIn(w, 'ai', 'piper-')[0]; p.status.conditions = [{ type: 'Ready', status: 'False' }]; p.status.containerStatuses[0].ready = false; } });
const seerrPod = fx.pods.media.pods.items[0].metadata.name;
await failure('a new critical alert', 4869, w => { w.alerts.data.alerts.push({ labels: { alertname: 'SeerrDown', severity: 'critical', namespace: 'media', pod: seerrPod }, state: 'firing', activeAt: '2026-11-13T04:00:00Z' }); }, 'critical-alert', { secondTick: true });
await failure('a new critical alert that starts exactly at the merge', 4869, w => { w.alerts.data.alerts.push({ labels: { alertname: 'SeerrDown', severity: 'critical', namespace: 'media', pod: seerrPod }, state: 'firing', activeAt: fx.prs.find(p => p.number === 4869).mergedAt }); }, 'critical-alert', { secondTick: true });
await failure('a crash loop of the update\'s container', 4870, w => { const c = podsIn(w, 'ai', 'piper-')[0].status.containerStatuses[0]; c.state = { waiting: { reason: 'CrashLoopBackOff' } }; c.restartCount = 4; }, 'crash-loop', { secondTick: true });
await failure('an image-pull failure of the update\'s container', 4869, w => { podsIn(w, 'media', 'seerr-')[0].status.containerStatuses[0].state = { waiting: { reason: 'ImagePullBackOff' } }; }, 'image-pull', { secondTick: true });
await failure('a container that cannot start, on two reads 900 s apart (M4)', 4869, w => { podsIn(w, 'media', 'seerr-')[0].status.containerStatuses[0].state = { waiting: { reason: 'CreateContainerConfigError', message: 'secret "seerr" not found' } }; }, 'not-ready', { secondTick: true });
await failure('a chart settled on the old version with its source settled too (no wrong verified)', 4873, w => { const h = hrOf(w, 'network/traefik-external'); h.status.history[0].chartVersion = '42.3.2+89dc66bab32a';
  w.charts = [{ metadata: { name: 'traefik-external-oci', namespace: 'network', generation: 1 }, status: { observedGeneration: 1, conditions: [{ type: 'Ready', status: 'True' }], artifact: { revision: '42.3.2@sha256:' + 'a'.repeat(64) } } }]; }, 'wrong-image');
await failure('a chart source failing on two reads 900 s apart (M4)', 4873, w => { const h = hrOf(w, 'network/traefik-external'); h.status.history[0].chartVersion = '42.3.2+89dc66bab32a';
  w.charts = [{ metadata: { name: 'traefik-external-oci', namespace: 'network', generation: 2 }, status: { observedGeneration: 2, conditions: [{ type: 'Ready', status: 'False', reason: 'OCIArtifactPullFailed' }, { type: 'Stalled', status: 'True' }] } }]; }, 'not-applied', { secondTick: true });
{
  // N3: churn counts only pods replaced after they were not Ready or restarting; a pod moved
  // while Ready (the descheduler, a drain) is recorded again and counted as a move
  const seerrW = (gen, ready = true) => { const w = world(); const p = podsIn(w, 'media', 'seerr-')[0]; if (gen) { p.metadata.uid += `-${gen}`; p.metadata.name += `-${gen}`; } if (!ready) { p.status.conditions = [{ type: 'Ready', status: 'False' }]; p.status.containerStatuses[0].ready = false; } return w; };
  // a sick pod (not Ready on a read under 600 s after the record) then replaced, three times
  const r0 = await tick(seerrW(0), { prs: [4869] });
  let prev = r0.memory, last, t = T1;
  for (let i = 1; i <= 3; i++) {
    t += 300e3; last = await tick(seerrW(i - 1, false), { prs: [4869], now: t, prev, doc: r0.doc }); prev = last.memory;
    t += 300e3; last = await tick(seerrW(i), { prs: [4869], now: t, prev, doc: r0.doc }); prev = last.memory;
  }
  ok(last.rec(4869).verdict === 'failed' && last.rec(4869).failing[0].class === 'churn' && /replaced 3 times after they were not Ready or restarting/.test(factOf(last.rec(4869), 'stable').detail), 'churn (N3): pods replaced three times after they were not Ready fail', last.rec(4869).why);
  // healthy pods moved three times: never churn, the moves are counted and shown
  const m0 = await tick(seerrW(0), { prs: [4869] });
  let pm = m0.memory, lm;
  for (let i = 1; i <= 3; i++) { lm = await tick(seerrW(i), { prs: [4869], now: T1 + i * 900e3, prev: pm, doc: m0.doc }); pm = lm.memory; }
  ok(lm.rec(4869).verdict === 'cannot-tell' && /moved \(Ready, no new restarts at its last read\)/.test(factOf(lm.rec(4869), 'stable').detail) && /pods Deployment\/media\/seerr moved 3x/.test(lm.table), 'N3: a Ready pod moved three times is not churn; the app needs a sample after the new rollout and the moves show', lm.rec(4869).why);
  const after = await tick(seerrW(3), { prs: [4869], now: T1 + 4 * 900e3, prev: pm, doc: m0.doc });
  ok(after.rec(4869).verdict === 'verified', 'N3: after the moves the new record soaks and verifies', after.rec(4869).why);
}
{
  // an alert that fired before the merge is not new; another app's in the target's namespace is not the target's
  const w = world();
  w.alerts.data.alerts.push({ labels: { alertname: 'SeerrDown', severity: 'critical', namespace: 'media', pod: seerrPod }, state: 'firing', activeAt: '2026-11-13T02:00:00Z' });
  w.alerts.data.alerts.push({ labels: { alertname: 'PiperDown', severity: 'critical', namespace: 'ai', pod: fx.pods.ai.pods.items[0].metadata.name }, state: 'firing', activeAt: '2026-11-13T04:00:00Z' });
  const radarr = hrOf(w, 'media/radarr') ? 'radarr' : null;
  if (radarr) w.pods.media.pods.items.push({ metadata: { name: 'radarr-6f7d9c8b5-abcde', namespace: 'media', uid: 'u-radarr', creationTimestamp: '2026-11-13T04:00:00Z', labels: { 'app.kubernetes.io/instance': 'radarr', 'pod-template-hash': '6f7d9c8b5' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'radarr-6f7d9c8b5' }] }, spec: { containers: [{ name: 'app', image: 'ghcr.io/home-operations/radarr:6' }] }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'app', ready: true, restartCount: 0, state: { running: {} } }] } });
  if (radarr) w.alerts.data.alerts.push({ labels: { alertname: 'RadarrDown', severity: 'critical', namespace: 'media', pod: 'radarr-6f7d9c8b5-abcde' }, state: 'firing', activeAt: '2026-11-13T04:00:00Z' });
  const r = (await twice(w, { prs: [4869] })).b;
  ok(!!radarr && r.rec(4869).verdict === 'verified' && /firing since before the merge: SeerrDown/.test(factOf(r.rec(4869), 'alerts').detail), 'alerts: one that fired before the merge is listed; another app\'s in the target\'s namespace (radarr in media) is not the target\'s', r.rec(4869).why);
  const w2 = world();
  w2.alerts.data.alerts.push({ labels: { alertname: 'BlackboxProbeFailed', severity: 'critical', namespace: 'media' }, state: 'firing', activeAt: '2026-11-13T04:00:00Z' });
  const r2 = await tick(w2, { prs: [4869] });
  ok(r2.rec(4869).verdict === 'cannot-tell' && factOf(r2.rec(4869), 'alerts').result === 'unreadable', 'alerts: a new alert in the target namespace that names no workload: cannot tell (never a pass)', r2.rec(4869).why);
  const w3 = world();
  podsIn(w3, 'ai', 'kokoro-')[0].status.containerStatuses[0].state = { waiting: { reason: 'CrashLoopBackOff' } };
  podsIn(w3, 'ai', 'kokoro-')[0].metadata.creationTimestamp = '2026-11-01T00:00:00Z';
  const r3 = await tick(w3, { prs: [4870] });
  ok(factOf(r3.rec(4870), 'pods').result === 'pass' && /made before the merge/.test(factOf(r3.rec(4870), 'pods').detail), 'pods: a crash loop in a pod made before the merge is listed, not charged to the update');
}

// ── 4. not yet and cannot tell ────────────────────────────────────────────────────
{
  const w = world(); w.source.status.artifact.revision = `main@sha1:${sha(4869)}`;
  const r = await tick(w, { prs: [4870] });
  ok(r.rec(4870).verdict === 'not-yet' && /does not contain dee1a27b yet/.test(factOf(r.rec(4870), 'source').detail) && factOf(r.rec(4870), 'image').result === 'waiting', 'not yet: Flux\'s source does not contain the merge; the later facts wait', r.rec(4870).why);
  const w2 = world(); for (const p of podsIn(w2, 'media', 'seerr-')) { const old = structuredClone(p); old.metadata.uid += '-old'; old.metadata.name += '-old'; old.metadata.labels['pod-template-hash'] = '0ldhash00'; old.metadata.ownerReferences = [{ kind: 'ReplicaSet', name: 'seerr-0ldhash00' }]; old.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1'; w2.pods.media.pods.items.push(old); }
  const r2 = await tick(w2, { prs: [4869] });
  ok(r2.rec(4869).verdict === 'not-yet' && factOf(r2.rec(4869), 'rollout').result === 'waiting' && factOf(r2.rec(4869), 'image').result === 'waiting', 'not yet: two templates side by side (rolling); the old image is not a failure while it rolls', r2.rec(4869).why);
  const wt = world(); { const p = structuredClone(podsIn(wt, 'media', 'seerr-')[0]); p.metadata.uid += '-t'; p.metadata.name += '-t'; p.metadata.deletionTimestamp = '2026-11-13T12:59:00Z'; wt.pods.media.pods.items.push(p); }
  const rt = await tick(wt, { prs: [4869] });
  ok(rt.rec(4869).verdict === 'not-yet' && /1 pod\(s\) terminating/.test(factOf(rt.rec(4869), 'rollout').detail), 'not yet: a pod still terminating', rt.rec(4869).why);
  const wn = world(); podsIn(wn, 'media', 'seerr-')[0].status.conditions = [{ type: 'Ready', status: 'False' }];
  const rn = await tick(wn, { prs: [4869] });
  ok(rn.rec(4869).verdict === 'not-yet' && /1 of 1 pod\(s\) not Ready/.test(factOf(rn.rec(4869), 'rollout').detail) && factOf(rn.rec(4869), 'stable').result === 'waiting', 'not yet: a pod not Ready on the first tick is still rolling (the rollout does not ignore readiness)', rn.rec(4869).why);
  const wp = world(); ksOf(wp, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'True' }, { type: 'Reconciling', status: 'True', reason: 'Progressing' }];
  const rp = (await twice(wp, { prs: [4869] })).b;
  ok(rp.rec(4869).verdict === 'not-yet' && factOf(rp.rec(4869), 'applied').result === 'waiting' && /Reconciling/.test(factOf(rp.rec(4869), 'applied').detail), 'not yet: a Kustomization still progressing does not pass, on any tick', rp.rec(4869).why);
  const w3 = world(); hrOf(w3, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'Unknown', reason: 'Progressing' }];
  ok((await tick(w3, { prs: [4869] })).rec(4869).verdict === 'not-yet', 'not yet: a HelmRelease still progressing');
  const wd = world(); hrOf(wd, 'media/seerr').status.history[0].status = 'pending-upgrade';
  const rd = (await twice(wd, { prs: [4869] })).b;
  ok(rd.rec(4869).verdict === 'not-yet' && /its last release is pending-upgrade/.test(factOf(rd.rec(4869), 'helmreleases').detail), 'not yet: a HelmRelease whose last release is not deployed does not pass', rd.rec(4869).why);
  const w4 = world(); w4.alertsUnreadable = true;
  const r4 = (await twice(w4, { prs: [4874] })).b;
  ok(r4.rec(4874).verdict === 'cannot-tell' && factOf(r4.rec(4874), 'alerts').result === 'unreadable' && factOf(r4.rec(4874), 'stable').result === 'pass', 'cannot tell: Prometheus unreadable; every other fact passes, and still no pass', r4.rec(4874).why);
  const w5 = world(); w5.pods.media.pods.items = [];
  const r5 = await tick(w5, { prs: [4869] });
  ok(r5.rec(4869).verdict !== 'verified' && /0\/1 running pods/.test(factOf(r5.rec(4869), 'rollout').detail), 'not finished: the controller wants one replica but no pod exists', factOf(r5.rec(4869), 'rollout').detail);
  const w6 = world(); w6.fail = { pods: true };
  ok((await tick(w6, { prs: [4869] })).rec(4869).verdict === 'cannot-tell', 'cannot tell: pods unreadable');
  const w7 = world(); delete ksOf(w7, 'media/seerr').status.inventory;
  ok(/the inventory of Kustomization media\/seerr/.test(factOf((await tick(w7, { prs: [4869] })).rec(4869), 'workloads').detail), 'cannot tell: a Kustomization with no inventory');
  const w8 = world(); w8.fail = { ks: true };
  ok((await tick(w8, { prs: [4869] })).rec(4869).verdict === 'cannot-tell', 'cannot tell: Kustomizations unreadable');
  const w9 = world(); ksOf(w9, 'media/seerr').spec.suspend = true;
  ok((await tick(w9, { prs: [4869] })).rec(4869).verdict === 'cannot-tell', 'cannot tell: the target\'s Kustomization is suspended');
  const w10 = world(); ksOf(w10, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'False', reason: 'DependencyNotReady' }];
  ok((await tick(w10, { prs: [4869] })).rec(4869).verdict === 'not-yet', 'not yet: DependencyNotReady behind a settled dependency is progressing (the settle facts)');
  const dep = ksOf(w10, `${ksOf(w10, 'media/seerr').spec.dependsOn[0].namespace || 'media'}/${ksOf(w10, 'media/seerr').spec.dependsOn[0].name}`);
  dep.status.conditions = [{ type: 'Ready', status: 'False', reason: 'HealthCheckFailed' }, { type: 'Stalled', status: 'True', reason: 'x' }];
  const r10 = await tick(w10, { prs: [4869] });
  ok(r10.rec(4869).verdict === 'cannot-tell' && /which is failing/.test(factOf(r10.rec(4869), 'applied').detail), 'cannot tell: waiting on a failing dependency that is not the update\'s (never charged to it)', r10.rec(4869).why);
  const wc = world(); const chainId = `${ksOf(wc, 'media/seerr').spec.dependsOn[1].namespace}/${ksOf(wc, 'media/seerr').spec.dependsOn[1].name}`;
  ksOf(wc, chainId).status.conditions = [{ type: 'Ready', status: 'False', reason: 'HealthCheckFailed' }, { type: 'Stalled', status: 'True' }];
  const rc = await tick(wc, { prs: [4869] });
  ok(rc.rec(4869).verdict === 'cannot-tell' && new RegExp(`${chainId}.*in the dependsOn chain.*is failing`).test(factOf(rc.rec(4869), 'applied').detail), 'cannot tell: a failing Kustomization in the chain is not ignored', factOf(rc.rec(4869), 'applied').detail);
  const wa = world(); ksOf(wa, 'flux-system/cluster-apps').status.conditions = [{ type: 'Ready', status: 'False', reason: 'BuildFailed' }, { type: 'Stalled', status: 'True' }];
  const ra = await tick(wa, { prs: [4869] });
  ok(ra.rec(4869).verdict === 'cannot-tell' && /cluster-apps \(applies the target\) is failing/.test(factOf(ra.rec(4869), 'applied').detail), 'cannot tell: a failing Kustomization that applies the target is not ignored', factOf(ra.rec(4869), 'applied').detail);
  const w11 = world(); w11.fail = { range: true };
  const r11 = (await twice(w11, { prs: [4874] })).b;
  ok(r11.rec(4874).verdict === 'verified' && r11.rec(4874).other_changes.complete === false, 'a pass stands with the other changes unreadable (they are listed as unreadable)');
  ok(V.verdictOf([{ fact: 'a', result: 'pass' }, { fact: 'b', result: 'unreadable', detail: 'x' }], { complete: true, changes: [] }).verdict === 'cannot-tell'
    && V.verdictOf([{ fact: 'a', result: 'pass' }, { fact: 'b', result: 'bogus' }], { complete: true, changes: [] }).verdict === 'cannot-tell'
    && V.verdictOf([{ fact: 'a', result: 'waiting' }, { fact: 'b', result: 'unreadable' }], {}).verdict === 'cannot-tell'
    && V.verdictOf([{ fact: 'a', result: 'fail', class: 'not-ready' }, { fact: 'b', result: 'unreadable' }], { complete: true, changes: [] }).verdict === 'failed', 'verdictOf: fail > unreadable > waiting > pass; an unknown result is cannot tell');
}

// Story 755: the one Ready pod cannot stand in for the controller's desired replicas.
{
  const c = w => w.controllers.deployments.items.find(c => c.metadata.namespace === 'media' && c.metadata.name === 'seerr');
  const w = world(); c(w).spec.replicas = 3;
  const r = (await twice(w, { prs: [4869] })).b;
  ok(r.rec(4869).verdict === 'not-yet' && /replicas 1\/3/.test(factOf(r.rec(4869), 'rollout').detail) && factOf(r.rec(4869), 'stable').result === 'waiting', '755 verify: one Ready pod of three is not a finished rollout', r.rec(4869).why);
  const lag = world(); c(lag).status.observedGeneration = 1;
  ok(/generation 2 not observed/.test(factOf((await tick(lag, { prs: [4869] })).rec(4869), 'rollout').detail), '755 verify: unobserved controller generation waits');
  for (const kind of ['deployments', 'statefulsets', 'daemonsets']) {
    const u = world(); u.fail = { [kind]: true };
    // Match the inventory kind to exercise each failed controller read in the verifier.
    const k = ksOf(u, 'media/seerr');
    for (const o of [k, hrOf(u, 'media/seerr')]) for (const e of o.status.inventory.entries) if (e.id === 'media_seerr_apps_Deployment') e.id = `media_seerr_apps_${kind === 'deployments' ? 'Deployment' : kind === 'statefulsets' ? 'StatefulSet' : 'DaemonSet'}`;
    const v = await tick(u, { prs: [4869] });
    ok(v.rec(4869).verdict === 'cannot-tell' && new RegExp(`unreadable: ${kind}`).test(factOf(v.rec(4869), 'rollout').detail), `755 verify: unreadable ${kind} cannot verify`, v.rec(4869).why);
  }
  const ds = world(), d = structuredClone(controllers755.DaemonSet); d.metadata.name = 'seerr'; d.status.updatedNumberScheduled = 1;
  ds.controllers.daemonsets.items.push(d);
  for (const o of [ksOf(ds, 'media/seerr'), hrOf(ds, 'media/seerr')]) for (const e of o.status.inventory.entries) if (e.id === 'media_seerr_apps_Deployment') e.id = 'media_seerr_apps_DaemonSet';
  const v = await tick(ds, { prs: [4869] });
  ok(factOf(v.rec(4869), 'rollout').result === 'waiting' && /updatedNumberScheduled 1\/3/.test(factOf(v.rec(4869), 'rollout').detail), '755 verify: a DaemonSet mid-rollout waits', v.rec(4869).why);
}

// ── 5. other changes: cannot tell which change did it, or the update's own ───────────────
{
  const bad = w => { for (const p of podsIn(w, 'network', 'cloudflare-tunnel-')) p.spec.containers[0].image = 'mirror.gcr.io/cloudflare/cloudflared:2026.10.7'; };
  const w = world(); bad(w);
  const r = await tick(w, { prs: [4874] });
  ok(r.rec(4874).verdict === 'failed' && r.rec(4874).attribution === 'cannot-tell-which-change' && /cannot tell which change did it: 89d9e394 #4873/.test(r.rec(4874).why), '#4874 fails while #4873 changed its chain: cannot tell which change did it, and #4873 is named', r.rec(4874).why);
  const w2 = world(); bad(w2);
  const o = await tick(w2, { prs: [4874], own: true, cfg: { write_history_events: true } });
  const p = planWith(o.doc, o.events, iso(T1));
  ok(o.events.length === 1 && o.events[0].type === 'escalated' && o.events[0].class === 'cannot-tell-which-change' && stateOf(p.doc, o.events[0].item_id) === 'escalated', 'on the lane\'s own merge it holds and reports: escalated (a person owns it), not failed (no revert owed)');
  const w3 = world(); for (const p of podsIn(w3, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1';
  const r3 = await tick(w3, { prs: [4869] });
  ok(r3.rec(4869).attribution === 'own-regression' && r3.rec(4869).other_changes.changes.length === 0 && fx.range.commits.length >= 7, '#4869 fails while seven later commits changed other apps only: the update\'s own regression', r3.rec(4869).why);
  const w4 = world(); for (const p of podsIn(w4, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1';
  w4.extraCommits = [{ sha: 'c'.repeat(40), at: '2026-11-13T12:50:00Z', subject: 'fix(seerr): a values change', pr: 9001, author: 'haynes-dev-bot[bot]', files: ['kubernetes/main/apps/media/seerr/app/helmrelease.yaml'] }];
  const r4 = await tick(w4, { prs: [4869] });
  ok(r4.rec(4869).attribution === 'cannot-tell-which-change' && r4.rec(4869).other_changes.changes[0]?.parts.includes('target kubernetes/main/apps/media/seerr') && r4.rec(4869).other_changes.changes[0].fetched_by_flux === false, 'a later change to the same app (not fetched by Flux yet): cannot tell which change did it', JSON.stringify(r4.rec(4869).other_changes));
  const w5 = world(); for (const p of podsIn(w5, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1'; w5.fail = { range: true };
  ok((await tick(w5, { prs: [4869] })).rec(4869).attribution === 'cannot-tell-which-change', 'a failure with the other changes unreadable: cannot tell which change did it (never charged to the update)');
  // L4: an earlier merge to the same scope whose own verdict is not final counts as another change
  const w6 = world(); for (const p of podsIn(w6, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1';
  const E = 'e9'.repeat(20);
  const earlier = { ...fx.prs.find(p => p.number === 4869), number: 9050, title: 'fix(container): update image ghcr.io/example/seerr-sidecar to v1.0.1', mergedAt: '2026-11-13T03:10:56Z', mergeCommit: { oid: E }, body: '| Package | Update | Change |\n|---|---|---|\n| ghcr.io/example/seerr-sidecar | patch | `1.0.0` → `1.0.1` |\n' };
  const d6 = V.docOf([earlier, fx.prs.find(p => p.number === 4869)], { repo: REPO, rules, at: iso(T1) });
  const id9050 = d6.events.find(e => e.carrier.pr === 9050).item_id;
  const mem9050 = JSON.stringify({ schema: 'haynes.upgrade-verify/v1', since: null, items: { [id9050]: { pr: 9050, merged_at: earlier.mergedAt, verdict: 'not-yet', final: false, files: ['kubernetes/main/apps/media/seerr/app/helmrelease.yaml'] } }, done: {} });
  const r6 = await tick(w6, { prs: [9050, 4869], onlyPrs: [9050, 4869], doc: d6, prev: mem9050 });
  ok(r6.rec(4869).attribution === 'cannot-tell-which-change' && r6.rec(4869).other_changes.complete && r6.rec(4869).other_changes.changes.some(c => c.pr === 9050 && c.before === true) && /#9050 \(merged before, not verified yet\)/.test(r6.rec(4869).why),
    'L4: an earlier merge to the same app whose own verdict is not final counts as another change', r6.rec(4869).why);
  const r6b = await tick(w6, { prs: [9050, 4869], onlyPrs: [9050, 4869], doc: d6 });
  ok(r6b.rec(4869).attribution === 'cannot-tell-which-change' && /an earlier merge not verified yet whose files were not read \(#9050\)/.test(r6b.rec(4869).other_changes.why), 'L4: an earlier unverified merge whose files are unknown makes the list incomplete (cannot tell which change did it)', JSON.stringify(r6b.rec(4869).other_changes));
  const r6c = await tick(w6, { prs: [9050, 4869], onlyPrs: [9050, 4869], doc: d6, prev: JSON.stringify({ ...JSON.parse(mem9050), done: { [id9050]: 'verified 2026-11-13T04:00:00.000Z' } }) });
  ok(r6c.rec(4869).attribution === 'own-regression', 'L4: an earlier merge whose own verdict is final does not count', r6c.rec(4869).why);
}

// ── 6. own images and their pin (H2) ─────────────────────────────────────────────────
{
  const img = rules.own_images.find(o => o.id === 'audio-authoring');
  const S = 'a1'.repeat(20), P = 'b2'.repeat(20), X = 'c3'.repeat(20), D = 'd4'.repeat(32);
  const src = { number: 9101, state: 'MERGED', title: 'fix(container): update python docker tag to v3.14.1', author: { login: 'app/renovate' }, mergedAt: '2026-11-13T05:00:00Z', mergedBy: { login: 'app/renovate' }, mergeCommit: { oid: S }, labels: [{ name: 'type/patch' }], body: '| Package | Update | Change |\n|---|---|---|\n| python | patch | `3.14.0` → `3.14.1` |\n', files: [{ path: 'scripts/audio-authoring/Dockerfile' }], changedFiles: 1 };
  const pinOf = (n, sha_, at, digest, name = 'ghcr.io/thaynes43/audio-authoring') => ({ number: n, state: 'MERGED', title: `chore(container): update ${name} docker digest`, author: { login: 'app/renovate' }, mergedAt: at, mergedBy: { login: 'app/renovate' }, mergeCommit: { oid: sha_ }, labels: [{ name: 'type/digest' }], body: `| Package | Update | Change |\n|---|---|---|\n| ${name} | digest | \`aaaaaaa\` → \`${digest.slice(0, 7)}\` |\n`, files: [{ path: img.pins[0] }], changedFiles: 1 });
  const pin = pinOf(9102, P, '2026-11-13T05:20:00Z', D);
  const base = () => {
    const w = world();
    w.ks = { items: [...w.ks.items, { metadata: { name: 'audio-authoring', namespace: 'dev', generation: 1, labels: { 'kustomize.toolkit.fluxcd.io/name': 'cluster-apps', 'kustomize.toolkit.fluxcd.io/namespace': 'flux-system' } }, spec: { path: './kubernetes/main/apps/dev/audio-authoring/app', sourceRef: { kind: 'GitRepository', name: 'haynes-ops', namespace: 'flux-system' } },
      status: { observedGeneration: 1, lastAppliedRevision: w.source.status.artifact.revision, lastAttemptedRevision: w.source.status.artifact.revision, conditions: [{ type: 'Ready', status: 'True', reason: 'ReconciliationSucceeded' }], inventory: { entries: [{ id: 'dev_audio-authoring_helm.toolkit.fluxcd.io_HelmRelease', v: 'v2' }] } } }] };
    w.hr = { items: [...w.hr.items, { metadata: { name: 'audio-authoring', namespace: 'dev', generation: 3, labels: { 'kustomize.toolkit.fluxcd.io/name': 'audio-authoring', 'kustomize.toolkit.fluxcd.io/namespace': 'dev' } }, spec: {},
      status: { observedGeneration: 3, conditions: [{ type: 'Ready', status: 'True', reason: 'UpgradeSucceeded' }], history: [{ chartName: 'app-template', chartVersion: '5.3.0', status: 'deployed', lastDeployed: '2026-11-13T05:22:00Z' }], inventory: { entries: [{ id: 'dev_audio-authoring_apps_Deployment', v: 'v1' }] } } }] };
    w.pods.dev = { pods: { items: [{ metadata: { name: 'audio-authoring-7f9c8d6b5-x1', namespace: 'dev', uid: 'u-audio-1', creationTimestamp: '2026-11-13T05:23:00Z', labels: { 'pod-template-hash': '7f9c8d6b5' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'audio-authoring-7f9c8d6b5' }] },
      spec: { containers: [{ name: 'app', image: `ghcr.io/thaynes43/audio-authoring:0.2.0@sha256:${D}` }] }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'app', imageID: `ghcr.io/thaynes43/audio-authoring@sha256:${D}`, ready: true, restartCount: 0, state: { running: {} } }] } }] }, cronjobs: { items: [] }, jobs: { items: [] } };
    const c = structuredClone(controllers755.Deployment); c.metadata.namespace = 'dev'; c.metadata.name = 'audio-authoring'; c.spec.replicas = 1; Object.assign(c.status, { replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 }); w.controllers.deployments.items.push(c);
    w.extraCommits = [{ sha: S, at: src.mergedAt, subject: src.title, pr: 9101, author: 'renovate[bot]', files: ['scripts/audio-authoring/Dockerfile'] }];
    w.runs = { [S]: [{ path: img.build, status: 'completed', conclusion: 'success', created_at: '2026-11-13T05:00:10Z', updated_at: '2026-11-13T05:06:00Z' }] };
    w.prHead = { 9102: '2026-11-13T05:12:00Z' };
    w.oldCommits = [{ sha: 'ab'.repeat(20), at: '2026-10-01T05:00:00Z', subject: 'feat: the app', pr: 8001, files: [...img.pins], patches: Object.fromEntries(img.pins.map(f => [f, `@@ -0,0 +1,3 @@\n+image:\n+  repository: ${img.image}\n+  tag: 0.2.0@sha256:${'a'.repeat(64)}`])) }];
    return w;
  };
  const run2 = (w, views_, o = {}) => tick(w, { prs: views_.map(v => v.number), onlyPrs: [9101], views: views_, ...o });
  // 1 push, no pin: awaiting, with the build's state; would write awaiting-pin
  const w = base(); w.extraCommits.push({ sha: 'e1'.repeat(20), at: '2026-11-13T05:10:00Z', subject: 'docs: a push', pr: 9103, author: 'haynes-dev-bot[bot]', files: ['docs/x.md'] });
  const r = await run2(w, [src]);
  ok(r.rec(9101).verdict === 'not-yet' && /awaiting the digest pin of audio-authoring: the build finished at 2026-11-13T05:06:00Z; no pin PR is open/.test(factOf(r.rec(9101), 'pin').detail), 'own image: not yet, awaiting the digest pin, with the build\'s state', r.rec(9101).why);
  ok(r.rec(9101).would_write.map(e => `${e.type}:${e.from}>${e.to}:${e.legal}`).join() === 'awaiting-pin:merged_unverified>awaiting_pin:true', 'own image: would write awaiting-pin (legal)');
  const o = await run2(base(), [src], { own: true, cfg: { write_history_events: true } });
  const p = planWith(o.doc, o.events, iso(T1));
  ok(o.events[0]?.type === 'awaiting-pin' && stateOf(p.doc, o.events[0].item_id) === 'awaiting_pin', 'own image, the lane\'s merge: awaiting-pin recorded, the item awaiting_pin');
  // H2 b, L-e, L-g: no pin is only awaiting; open on two nights and enough ticks it needs a person; a practice item is then given up
  const w2 = base(); for (let i = 0; i < 6; i++) w2.extraCommits.push({ sha: `e${i}`.repeat(20), at: `2026-11-13T05:1${i}:00Z`, subject: 'a push', pr: 9200 + i, author: 'haynes-dev-bot[bot]', files: ['docs/x.md'] });
  const n1 = await run2(w2, [src], { cfg: { needs_person_min_ticks: 3 } });
  const n2 = await run2(w2, [src], { now: T1 + DAY, prev: n1.memory, doc: n1.doc, cfg: { needs_person_min_ticks: 3 } });
  const n3 = await run2(w2, [src], { now: T1 + DAY + 900e3, prev: n2.memory, doc: n1.doc, cfg: { needs_person_min_ticks: 3 } });
  ok(n1.rec(9101).verdict === 'not-yet' && !n2.rec(9101).needs_person && n3.rec(9101).verdict === 'not-yet' && n3.rec(9101).needs_person === true && /^NEEDS A PERSON: open on 2 of the lane's nights .* and 3 ticks/.test(n3.rec(9101).why) && /GIVEN UP, NEEDS A PERSON/.test(n3.table) && n3.summary.needs_person.join() === '9101',
    'own image (H2 b, L-e): no pin is never failed; on the second night it needs a person only once it has the minimum ticks (2 ticks over 2 nights: not yet marked)', n3.rec(9101).why);
  ok(n3.rec(9101).gave_up === true && n3.rec(9101).final === true && /given-up/.test(JSON.parse(n3.memory).done[n3.rec(9101).item]) && n3.summary.given_up.join() === '9101', 'L-g: a practice item that needs a person is given up: final, in done, not judged again');
  // H2 a, L-d: commits to the pins file that are not the pin; a pin made after the build started (before it finished) is the pin
  const w3 = base();
  w3.extraCommits.push({ sha: X, at: '2026-11-13T05:15:00Z', subject: 'fix(audio-authoring): a values change by the shepherd', pr: 9104, author: 'haynes-ops-bot[bot]', files: [img.pins[0]], patches: { [img.pins[0]]: '@@ -40,3 +40,3 @@\n-  replicas: 0\n+  replicas: 1' } });
  const other = pinOf(9105, 'f5'.repeat(20), '2026-11-13T05:16:00Z', 'e'.repeat(64), 'ghcr.io/thaynes43/blender-authoring');
  w3.extraCommits.push({ sha: other.mergeCommit.oid, at: other.mergedAt, subject: other.title, pr: 9105, author: 'renovate[bot]', files: [img.pins[0]], patches: { [img.pins[0]]: `@@ -60,3 +60,3 @@\n   repository: ghcr.io/thaynes43/blender-authoring\n-  tag: 0.1.1@sha256:${'1'.repeat(64)}\n+  tag: 0.1.1@sha256:${'e'.repeat(64)}` } });
  const early = pinOf(9106, 'a7'.repeat(20), '2026-11-13T05:17:00Z', 'b'.repeat(64));
  w3.extraCommits.push({ sha: early.mergeCommit.oid, at: early.mergedAt, subject: early.title, pr: 9106, author: 'renovate[bot]', files: [img.pins[0]] });
  w3.prHead = { 9106: '2026-11-13T04:59:00Z' }; // made before this build started: another build's digest
  const r3 = await run2(w3, [src, other, early]);
  ok(r3.rec(9101).verdict === 'not-yet' && /not the pin: c3c3c3c3 #9104 \(not an update of audio-authoring\), f5f5f5f5 #9105 \(not an update of audio-authoring\), #9106 \(made 2026-11-13T04:59:00Z, before this build started at 2026-11-13T05:00:10Z/.test(factOf(r3.rec(9101), 'pin').detail),
    'own image (H2 a): a shepherd edit of the pins file, a pin of another image and a pin made before this build started are not the pin', factOf(r3.rec(9101), 'pin').detail);
  const w3b = base(); w3b.extraCommits.push({ sha: early.mergeCommit.oid, at: early.mergedAt, subject: early.title, pr: 9106, author: 'renovate[bot]', files: [img.pins[0]] });
  w3b.prHead = { 9106: '2026-11-13T05:03:00Z' }; // after the build started at 05:00:10, before it finished at 05:06 (it signs after pushing)
  ok(/pinned by #9106 .* made after this build started at 2026-11-13T05:00:10Z/.test(factOf((await run2(w3b, [src, early])).rec(9101), 'pin').detail), 'L-d: a pin made after the build started, before its last update, is the pin (the run\'s start ties them)');
  // the pin, made after the build: verified through it
  const pinned = () => { const w6 = base(); w6.extraCommits.push({ sha: P, at: pin.mergedAt, subject: pin.title, pr: 9102, author: 'renovate[bot]', files: [img.pins[0]] });
    w6.source.status.artifact.revision = `main@sha1:${P}`; // Flux fetched the pin, and the target applied it
    for (const k of w6.ks.items) { k.status.lastAppliedRevision = w6.source.status.artifact.revision; k.status.lastAttemptedRevision = w6.source.status.artifact.revision; }
    for (const pp of w6.pods.dev.pods.items) pp.spec.nodeName = 'talosw01';
    return w6; };
  const w6 = pinned();
  const a6 = await run2(w6, [src, pin]);
  const b6 = await run2(w6, [src, pin], { now: T2, prev: a6.memory, doc: a6.doc });
  ok(a6.rec(9101).verdict === 'not-yet' && b6.rec(9101).verdict === 'verified' && /pinned by #9102 .* made after this build started/.test(factOf(b6.rec(9101), 'pin').detail) && /1 container\(s\) in dev\/audio-authoring run ghcr\.io\/thaynes43\/audio-authoring d4d4d4d/.test(factOf(b6.rec(9101), 'image').detail), 'own image: verified through its pin #9102 (the new digest runs and is stable)', b6.rec(9101).why);
  // N1: after the pin merged, its rollout can fail; before it, nothing does
  const w6f = pinned(); for (const pp of w6f.pods.dev.pods.items) { pp.spec.containers[0].image = `ghcr.io/thaynes43/audio-authoring:0.2.0@sha256:${'1'.repeat(64)}`; pp.status.containerStatuses[0].imageID = `ghcr.io/thaynes43/audio-authoring@sha256:${'1'.repeat(64)}`; }
  ok((await run2(w6f, [src, pin])).rec(9101).failing?.[0]?.class === 'wrong-image', 'N1: after the pin merged its rollout fails (the old digest runs)');
  // OP1600: a later pin of a newer build in its place
  const D2 = 'e5'.repeat(32), P2 = 'f6'.repeat(20), pin2 = pinOf(9109, P2, '2026-11-13T06:20:00Z', D2), pins = (x, y) => ({ [img.pins[0]]: `@@ -20,5 +20,5 @@\n             image:\n               repository: ghcr.io/thaynes43/audio-authoring\n-              tag: 0.2.0@sha256:${x}\n+              tag: 0.2.0@sha256:${y}` });
  const w6n = later(pinned(), { sha: P2, at: pin2.mergedAt, subject: pin2.title, pr: 9109, author: 'renovate[bot]', files: [img.pins[0]], patches: pins(D, D2) });
  w6n.extraCommits[1].patches = pins('a'.repeat(64), D);
  for (const pp of w6n.pods.dev.pods.items) { pp.spec.containers[0].image = `ghcr.io/thaynes43/audio-authoring:0.2.0@sha256:${D2}`; pp.status.containerStatuses[0].imageID = `ghcr.io/thaynes43/audio-authoring@sha256:${D2}`; }
  const r6n = (await run2(w6n, [src, pin, pin2])).rec(9101);
  ok(r6n.verdict === 'replaced' && r6n.replaced_by?.[0]?.to === 'a newer build' && r6n.replaced_by[0].pr === 9109, 'own image (OP1600): a later pin replaced it, told as a newer build and not by its unchanged tag', `${r6n.verdict} ${factOf(r6n, 'image').detail}`);
  const w7 = base(); w7.runs[S][0].conclusion = 'cancelled';
  const r7 = await run2(w7, [src]);
  ok(r7.rec(9101).verdict === 'not-yet' && /the build .* ended cancelled \(a later build may carry the change\)/.test(factOf(r7.rec(9101), 'pin').detail) && r7.rec(9101).pin.state === 'awaiting (build failed)', 'N1: a cancelled build is not a failure: awaiting the pin, with the reason', r7.rec(9101).why);
  const w7b = base(); w7b.runs[S][0].conclusion = 'failure';
  ok((await run2(w7b, [src])).rec(9101).verdict === 'not-yet', 'N1: a failed build is not a failure either');
  const openPin = { pr: 9110, lane: 'BLOCKED', class: 'check-failing-after-retry', reason: 'failing: Flux Local - Test (main) after a retry', packages: [{ name: 'ghcr.io/thaynes43/audio-authoring', to: 'abc1234' }], files: [img.pins[0]] };
  const r8 = await run2(base(), [src], { deps: { records: [openPin] } });
  ok(r8.rec(9101).verdict === 'not-yet' && /pin PR #9110 is blocked: check-failing-after-retry: failing: Flux Local - Test \(main\) after a retry/.test(factOf(r8.rec(9101), 'pin').detail), 'N1: a blocked pin PR is not a failure: awaiting, with its class and reason', r8.rec(9101).why);
  const r8b = await run2(base(), [src], { deps: { records: [{ ...openPin, lane: 'LANE-B-AGENT', class: 'rule-agent' }] } });
  ok(r8b.rec(9101).verdict === 'not-yet' && /pin PR #9110 is open \(LANE-B-AGENT\/rule-agent\)/.test(factOf(r8b.rec(9101), 'pin').detail), 'own image: an open pin PR that is not blocked: still awaiting, named');
  const w4 = base(); w4.runs[S][0].status = 'in_progress';
  ok((await run2(w4, [src])).rec(9101).verdict === 'not-yet', 'own image: a build still running is not yet');
  const w5 = base(); w5.runs = {};
  const r5 = await run2(w5, [src]);
  ok(r5.rec(9101).verdict === 'not-yet' && /the run of .* could not be read/.test(factOf(r5.rec(9101), 'pin').detail), 'N1: the build unreadable keeps it awaiting (never failed), saying so', r5.rec(9101).why);

  // OP1604: a held merge of our own image is released by the facts of the image that main pins; the
  // versions inside it (python here) are the word of the file
  const AT = d => `${img.image}:0.2.0@sha256:${d}`, DEV = 'audio-authoring-tool', LATER = '2026-11-13T06:00:00Z';
  const free = async (w, views_ = [src, pin], { app_check = 'none', rules: other } = {}) => { for (const x of w.pods.dev.pods.items) x.status.conditions[0].lastTransitionTime ??= iso(T1 - 1200e3);
    return (await tick(w, { prs: views_.map(v => v.number), onlyPrs: [], views: views_, deps: { release: ctx => R.releaseFacts({ entry: { merge_commit: S, runs: [{ name: 'python', version: '3.14.1' }], app_check }, merged: src.mergedAt, digest: false, decision: { sha: w.source.status.artifact.revision.slice(10), at: iso(T1 - 3600e3) } }, other ? { ...ctx, rules: other(ctx.rules) } : ctx) } })).release; };
  const UNSEEN = 'our own image: the versions inside it were not checked', fine = await free(pinned());
  ok(fine?.ok && fine.notes.join('|') === `the app has no check of its own, so the lane did not check that it answers|${UNSEEN}` && /^pin: pass \(pinned by #9102 /.test(fine.checks[0]) && fine.checks.some(c => /^image: pass \(1 container\(s\) in dev\/audio-authoring run ghcr\.io\/thaynes43\/audio-authoring d4d4d4d/.test(c)) && ['applied', 'helmreleases', 'rollout', 'pods', 'alerts', 'stable'].every(f => fine.checks.some(c => c.startsWith(`${f}: pass (`))),
    'OP1604 own image: every fact of the pinned image passes, and what was not checked is said', JSON.stringify(fine));
  const newerPin = await free(w6n, [src, pin, pin2]);
  ok(newerPin?.ok && newerPin.checks.some(c => /^image: pass \(.*was replaced by a newer build/.test(c)), 'OP1604 own image: a later pin of a newer build is as good', JSON.stringify(newerPin));
  // the facts follow one pin: a second own image of the merge, and a build that is not known as good, are said
  const twoImages = pinned(); twoImages.extraCommits[0].files.push('scripts/blender-authoring/Dockerfile');
  const blender = rules.own_images.find(x => x.id === 'blender-authoring');
  twoImages.oldCommits.push({ sha: 'ba'.repeat(20), at: '2026-10-01T05:00:00Z', subject: 'feat: the other app', pr: 8002, files: [...blender.pins], patches: Object.fromEntries(blender.pins.map(f => [f, `@@ -0,0 +1,3 @@\n+image:\n+  repository: ${blender.image}\n+  tag: 0.1.1@sha256:${'1'.repeat(64)}`])) });
  const TWO = 'it changed more than one of our own images (audio-authoring, blender-authoring): only the first pin found was checked', LATE = 'its own build is not known to have succeeded, so the pin can carry an older one', two = await free(twoImages);
  ok(two?.ok && two.notes.includes(TWO) && two.notes.includes(UNSEEN) && !fine.notes.some(x => x === TWO || x === LATE), 'OP1604 own image: a merge that changed two of them says that one pin was checked, and only then', JSON.stringify(two));
  for (const [name, edit] of [['failed', w => { w.runs[S][0].conclusion = 'failure'; }], ['is still running', w => { w.runs[S][0].status = 'in_progress'; }], ['cannot be read', w => { w.runs = {}; }]]) {
    const w = pinned(); edit(w); const r = await free(w);
    ok(r?.ok ? r.notes.includes(LATE) : /^pin: /.test(r?.why), `OP1604 own image: a pin although the build of the merge ${name}: said, or no release`, JSON.stringify(r));
  }
  // a CronJob of it: names the same build as the pods, and its newest Job since the merge ran that build
  const job = (d, made = LATER, cond = 'Complete') => ({ metadata: { name: `${DEV}-1`, namespace: 'dev', creationTimestamp: made, ownerReferences: [{ kind: 'CronJob', name: DEV }] }, spec: { template: { spec: { containers: [{ name: 'tool', image: AT(d) }] } } }, status: { completionTime: made, conditions: [{ type: cond, status: 'True' }] } });
  const cron = (named, jobs, edit = () => {}, w = pinned()) => { w.pods.dev.cronjobs = { items: [{ metadata: { name: DEV, namespace: 'dev' }, spec: { schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { containers: [{ name: 'tool', image: AT(named) }] } } } } }, status: {} }] }; w.pods.dev.jobs = { items: jobs };
    hrOf(w, 'dev/audio-authoring').status.inventory.entries.push({ id: `dev_${DEV}_batch_CronJob`, v: 'v1' }); edit(w); return w; };
  const only = w => { hrOf(w, 'dev/audio-authoring').status.inventory.entries = [{ id: `dev_${DEV}_batch_CronJob`, v: 'v1' }]; };
  const beside = await free(cron(D, [job(D)])), lone = await free(cron(D, [job(D)], only)), foreign = await free(cron(D, [], w => { w.pods.dev.cronjobs.items[0].spec.jobTemplate.spec.template.spec.containers[0].image = 'ghcr.io/thaynes43/blender-authoring:0.1.1'; }));
  ok([beside, lone].every(r => r?.ok && r.checks.some(c => /^exercised: pass \(/.test(c))) && foreign?.ok && !foreign.checks.some(c => /^exercised/.test(c)), 'OP1604 own image: with a CronJob that ran the new build, beside its Deployment or alone; one of another image is not asked', JSON.stringify([beside, lone, foreign]));
  const failLog = pinned(); failLog.fail = { log: true }; const failPin = pinned(); failPin.fail = { commit: P };
  const young = pinned(); for (const x of young.pods.dev.pods.items) x.status.conditions[0].lastTransitionTime = iso(T1 - 60e3);
  const redHr = pinned(); Object.assign(hrOf(redHr, 'dev/audio-authoring').status.conditions[0], { status: 'False', reason: 'UpgradeFailed', lastTransitionTime: '2026-10-01T00:00:00Z' });
  for (const [name, r, re] of [['main does not pin the new build yet', await free(base(), [src]), /^pin: waiting \(awaiting the digest pin of audio-authoring: the build finished at /], ['the history of the pin cannot be read', await free(failLog), /^pin: unreadable /], ['what the pin changed cannot be read', await free(failPin), /^pin: unreadable \(the files of b2b2b2b2, the pin\)$/],
    ['the old build runs', await free(w6f), /^image: fail /], ['its pod is Ready for a minute only', await free(young), /^stable: waiting /], ['its HelmRelease failed', await free(redHr), /^helmreleases: /], ['the file does not say that it has no check of its own', await free(pinned(), [src, pin], { app_check: null }), /^app-check: the app has no check of its own, and the file /],
    ['the rules know no pin for it', await free(pinned(), [src, pin], { rules: r => ({ ...r, own_images: r.own_images.map(o => ({ ...o, pin_automerge: false })) }) }), /^applied: unreadable /],
    ['its CronJob has not run since the merge', await free(cron(D, [])), /^exercised: waiting /], ['its CronJob ran the old build only', await free(cron(D, [job('a'.repeat(64))])), /^exercised: waiting /], ['its CronJob ran only before the merge', await free(cron(D, [job(D, '2026-11-13T04:00:00Z')])), /^exercised: waiting /], ['its CronJob failed', await free(cron(D, [job(D, LATER, 'Failed')])), /^exercised: unreadable /],
    ['its CronJob is suspended', await free(cron(D, [job(D)], w => { w.pods.dev.cronjobs.items[0].spec.suspend = true; })), /^exercised: unreadable \(.*is suspended: no run comes until someone resumes it/], ['its CronJob names another build than its pods run', await free(cron('1'.repeat(64), [job('1'.repeat(64))])), /^image: waiting \(CronJob dev\/audio-authoring-tool names .*, not what its pods run\)$/],
    ['it is a CronJob alone and names the old build', await free(cron('1'.repeat(64), [job('1'.repeat(64))], only)), /^image: fail /]])
    ok(r?.ok === false && re.test(r.why), `OP1604 own image: no release while ${name}`, JSON.stringify(r));
}

// ── 7. practice never reaches the history ─────────────────────────────────────────────
{
  const r = (await twice(world(), { prs: [4874], cfg: { write_history_events: true } })).b;
  ok(r.rec(4874).verdict === 'verified' && r.events.length === 0 && r.summary.practice_events_not_written === 1, 'practice with the setting on: still no event for the history');
  const forged = V.eventsFor({ id: r.doc.events[0].item_id, pr: 4874, state: 'merged_unverified', attempt: 1, merge_commit: sha(4874) }, { verdict: 'verified', why: 'x', facts: [], other_changes: { complete: true, changes: [] } }, iso(T1), REPO);
  const p = planWith(r.doc, forged, iso(T1));
  ok(p.ok && p.events.length === 0 && p.notes.unrecorded.some(u => /did not make \(practice\)/.test(u.why)) && stateOf(p.doc, forged[0].item_id) === 'merged_unverified', 'the history refuses a verifier event on a merge the lane did not make');
  const own = (await twice(world(), { prs: [4874], own: true })).b;
  ok(own.rec(4874).verdict === 'verified' && own.events.length === 0 && own.summary.events_for_history === 0, 'the lane\'s own merge with the setting off (as git ships): verified, no event');
  const ownOn = (await twice(world(), { prs: [4874], own: true, cfg: { write_history_events: true } })).b;
  const p2 = planWith(ownOn.doc, ownOn.events, iso(T2));
  ok(ownOn.events.length === 1 && ownOn.events[0].type === 'verified' && p2.events.length === 1 && stateOf(p2.doc, ownOn.events[0].item_id) === 'done' && ownOn.events[0].evidence.checks.length >= 8, 'the lane\'s own merge with the setting on: verified recorded, the item done, the facts in evidence.checks');
  const again = planWith(p2.doc, ownOn.events, iso(T2));
  ok(again.ok && again.events.length === 0, 'the same event twice is a duplicate the history drops');
  const notYet = await tick(world(), { prs: [4874], own: true, cfg: { write_history_events: true } });
  ok(notYet.rec(4874).verdict === 'not-yet' && notYet.events.length === 0, 'not yet writes no event');
}

// ── 8. the practice bound, the memory, the cap, the fair order, the time budget ───────────
{
  const w = world(); w.installed = [{ sha: 'f'.repeat(40), at: '2026-11-13T09:30:00Z' }, { sha: '9'.repeat(40), at: '2026-11-13T03:12:30Z' }];
  const r = await tick(w, { onlyPrs: null });
  ok(r.summary.since === '2026-11-13T03:12:30.000Z' && /first commit on main that added night-verify\.mjs: 99999999/.test(r.summary.since_basis), 'bound: since is the oldest commit of night-verify.mjs on main (a fact in git)', JSON.stringify([r.summary.since, r.summary.since_basis]));
  ok(r.summary.evaluated.sort().join() === '4870,4873,4874', 'bound: only merges at or after it are practised (#4869 and #4871 merged before)', r.summary.evaluated.join());
  const r2 = await tick(world(), { onlyPrs: null });
  ok(r2.summary.evaluated.length === 0 && /unreadable: when the verifier was installed/.test(r2.summary.why_not) && r2.memory === null, 'bound: an unreadable install time practises nothing (never the backfill) and writes no memory');
  const r3 = await tick(world(), { onlyPrs: null, prev: r.memory });
  ok(r3.summary.since === r.summary.since && !r3.calls.some(c => /night-verify\.mjs/.test(decodeURIComponent(c))), 'bound: kept in the memory, not read again');
  // L3: a tick that cannot list the practice candidates keeps the open records and done
  const keep = await tick(world(), { onlyPrs: null, prev: JSON.stringify({ ...JSON.parse(r.memory), since: null, done: { x: 'verified 2026-11-13T00:00:00.000Z' } }) });
  const km0 = JSON.parse(keep.memory || '{"items":{},"done":{}}');
  ok(Object.values(km0.items).filter(x => !x.final).length === Object.values(JSON.parse(r.memory).items).filter(x => !x.final).length && km0.done.x && Object.values(km0.items).every(x => x.baseline !== undefined), 'L3: a tick that could not list the practice candidates (no install time) drops no open record and keeps done');
  const off = await tick(world(), { onlyPrs: null, prev: JSON.stringify({ ...JSON.parse(r.memory), done: { x: 'verified 2026-11-13T00:00:00.000Z' } }), cfg: { practice: false } });
  ok(JSON.parse(off.memory).done.x, 'L3: a tick with practice off keeps done');
  ok((await tick(world(), { onlyPrs: null, prev: r.memory, deps: {} })).memory !== null, 'memory: kept and written again on the next tick');
  const unread = await V.verifyPhase({ rules, run: fake(world()).run, repo: REPO, now: T1, clock: () => T1, prevText: r.memory, prevUnreadable: true, deps: { alertSubject: N.alertSubject, getJson: gjOf(world()) } });
  ok(unread.memory === null && /memory is unknown; nothing judged, the memory is kept/.test(unread.summary.why_not), 'L3: upgrade-lane-state unreadable: nothing judged, no memory written (the last one stays)');
  // own merges are verified whatever the bound
  const r4 = await tick(world(), { onlyPrs: null, own: true });
  ok(r4.summary.evaluated.length === 5, 'the lane\'s own merges are verified whatever the practice bound');
  // final practice verdicts are not judged again; non-final ones are
  const wb = world(); wb.installed = [{ sha: '9'.repeat(40), at: '2026-11-13T03:00:00Z' }];
  const t1 = await tick(wb, { onlyPrs: null }), t2 = await tick(wb, { onlyPrs: null, now: T2, prev: t1.memory }), t3 = await tick(wb, { onlyPrs: null, now: T3, prev: t2.memory });
  ok(t1.summary.verdicts.verified.join() === '4871' && t2.summary.verdicts.verified.length === 4 && t3.summary.evaluated.length === 0 && Object.keys(JSON.parse(t3.memory).done).length === 5 && /VERIFIED/.test(t3.table), 'memory: a final practice verdict is kept and not judged again', JSON.stringify(t3.summary.evaluated));
  // the per-tick cap and the fair order
  const c1 = await tick(world(), { cfg: { max_items_per_tick: 2 } });
  const c2 = await tick(world(), { cfg: { max_items_per_tick: 2 }, now: T2, prev: c1.memory });
  ok(c1.summary.evaluated.length === 2 && c1.summary.deferred.length === 3 && c2.summary.evaluated.every(n => !c1.summary.evaluated.includes(n)), 'cap: two per tick, and the next tick takes the least recently judged', JSON.stringify([c1.summary.evaluated, c2.summary.evaluated]));
  // the byte budget: an open record (with the pods recorded for stability) goes last
  const k = await tick(world(), { cfg: { max_state_bytes: 9000 } });
  const km = JSON.parse(k.memory), openKept = Object.values(km.items).filter(x => !x.final);
  ok(Buffer.byteLength(k.memory) <= 9000 && k.summary.trimmed === 1 && k.summary.compacted > 0 && openKept.length === 4 && openKept.every(x => x.baseline?.pods) && openKept.some(x => x.compacted),
    'memory over max_state_bytes: the final record goes first, then the open ones lose their details and keep their recorded pods', `${Buffer.byteLength(k.memory)} bytes ${JSON.stringify(k.summary)}`.slice(0, 400));
  ok(/\(facts and other changes cut to keep data\.verify within max_state_bytes/.test(k.table), 'memory: the morning view says when a record\'s details were cut');
  const named = JSON.parse((await tick(world())).memory); for (const x of Object.values(named.items)) Object.assign(x, { not_checked: 'not checked: x', others_down: 4 });
  const cut = Object.values(JSON.parse((await tick(world(), { cfg: { max_items_per_tick: 1, max_state_bytes: 9000 }, now: T2, prev: JSON.stringify(named) })).memory).items).filter(x => x.compacted && x.verdict_at !== iso(T2));
  ok(cut.length && cut.every(x => x.not_checked === 'not checked: x' && x.others_down === 4), '1601 L1: a record whose details were cut still names what was not checked, and that other apps were down (OP1605)', String(cut.length));
  const k2 = await tick(world(), { cfg: { max_state_bytes: 9000 }, now: T2, prev: k.memory });
  ok([4869, 4870, 4873, 4874].every(n => k2.summary.verdicts.verified.includes(n)) && Buffer.byteLength(k2.memory) <= 9000, 'memory over budget: the next tick still verifies the open items against the kept pods', JSON.stringify(k2.summary.verdicts));
  const kc = await tick(world(), { cfg: { max_items_kept: 2 } });
  const kcm = JSON.parse(kc.memory);
  ok(Object.keys(kcm.items).length === 4 && Object.values(kcm.items).every(x => !x.final) && kc.summary.trimmed === 1, 'memory: max_items_kept drops final records only, never an open one', JSON.stringify(kc.summary));
  const big = { schema: 'haynes.upgrade-verify/v1', since: null, items: { open1: { pr: 1, merged_at: '2026-11-13T00:00:00Z', verdict: 'not-yet', why: 'x', facts: [{ fact: 'image', result: 'pass', detail: 'y'.repeat(800) }], baseline: { at: '2026-11-13T01:00:00Z', pods: { u1: { name: 'p', restarts: { app: 0 } } } }, final: false } },
    done: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`renovate-pr:${i.toString(16).padStart(24, '0')}`, 'verified 2026-11-13T00:00:00.000Z'])) };
  const fm = V.fitMemory(big, { max_items_kept: 60, max_state_bytes: 9000 }, id => id === 'open1', id => (id === 'open1' ? '2026-11-13' : `2026-11-01-${id}`));
  ok(Buffer.byteLength(fm.text) <= 9000 && JSON.parse(fm.text).items.open1?.baseline?.pods?.u1 && fm.counts.done_trimmed > 0 && !fm.counts.trimmed_open, 'memory: done over the budget is trimmed, oldest first, before an open record is touched', JSON.stringify(fm.counts));
  ok(V.parseMemory('not json').ok === false && V.parseMemory(null).absent === true, 'memory: an unparseable data.verify starts a new one; none is absent');
  // L1: the time budget before each shared read
  const late = await tick(world(), { startedAt: T1 - 200e3 });
  ok(late.summary.evaluated.length === 0 && /time budget \(150 s of the tick\) was used before reading the Flux objects; nothing more this tick, the memory is kept/.test(late.summary.why_not) && late.memory === null && !late.calls.some(c => /kubectl get kustomizations|compare/.test(c)), 'L1: a phase that starts after time_budget_seconds reads nothing shared, judges nothing, keeps the memory', late.summary.why_not);
  const lateP = await tick(world(), { onlyPrs: null, startedAt: T1 - 200e3 });
  ok(/used before reading the install time/.test(lateP.summary.why_not) && lateP.calls.length === 0, 'L1: in practice it stops before the install-time read too');
  const f2 = fake({ ...world(), ledger: { metadata: { name: 'upgrade-ledger', resourceVersion: '5' }, data: { meta: 'not json', items: '{}', events: '' } } });
  const nh = await V.verifyPhase({ rules, run: f2.run, repo: REPO, now: T1, startedAt: T1, clock: () => T1, deps: { alertSubject: N.alertSubject, getJson: gjOf(world()) } });
  ok(nh.summary.evaluated.length === 0 && /the history could not be read/.test(nh.summary.why_not) && nh.memory === null, 'a history it cannot read: nothing judged, it says why, the memory is kept');
  ok(V.verifyLine(t2.summary).includes('verified #') && /\(\d+ GitHub\)/.test(V.verifyLine(t2.summary)) && V.verifyLine({ error: 'x' }) === 'FAILED: x', 'the log line, with the GitHub read count');
  // needs a person: a cannot-tell that stays open on the lane's nights
  const wp = world(); wp.alertsUnreadable = true;
  const c3 = { needs_person_min_ticks: 3 };
  const p1 = await tick(wp, { prs: [4869], cfg: c3 }), p2 = await tick(wp, { prs: [4869], now: T2, prev: p1.memory, doc: p1.doc, cfg: c3 }), p3 = await tick(wp, { prs: [4869], now: T1 + DAY, prev: p2.memory, doc: p1.doc, cfg: c3 });
  ok(!p2.rec(4869).needs_person && p3.rec(4869).needs_person === true && p3.rec(4869).nights.length === 2 && /given up: cannot-tell since .* over 2 night\(s\)/.test(p3.table), 'needs a person: a cannot-tell open on two of the lane\'s nights and three ticks (two ticks of one night count once)', JSON.stringify(p3.rec(4869).nights));
  // L-e: an item merged late and open at the first tick of the next night is not marked after two ticks
  const q1 = await tick(wp, { prs: [4869], now: Date.parse('2026-11-13T10:40:00Z') }), q2 = await tick(wp, { prs: [4869], now: Date.parse('2026-11-14T06:00:00Z'), prev: q1.memory, doc: q1.doc });
  ok(q2.rec(4869).nights.length === 2 && q2.rec(4869).ticks === 2 && !q2.rec(4869).needs_person, 'L-e: two local dates in two ticks are not enough (needs_person_min_ticks, 8 in git)', JSON.stringify([q2.rec(4869).nights, q2.rec(4869).ticks]));
}

// ── 9. the review of PR 4880 ─────────────────────────────────────────────────────────
{
  // H1: a short digest of digits only is still a digest (decided by the recorded update type)
  const D = '9014532' + 'a'.repeat(57);
  const v = { ...fx.prs.find(p => p.number === 4869), labels: [{ name: 'renovate/container' }, { name: 'type/digest' }], body: '| Package | Update | Change |\n|---|---|---|\n| ghcr.io/seerr-team/seerr | digest | `abcd123` → `9014532` |\n' };
  const w = world(); for (const p of podsIn(w, 'media', 'seerr-')) { p.spec.containers[0].image = `ghcr.io/seerr-team/seerr:v3.5.2@sha256:${D}`; p.status.containerStatuses[0].imageID = `ghcr.io/seerr-team/seerr@sha256:${D}`; }
  const h1 = (await twice(w, { prs: [4869], views: [v] })).b;
  ok(h1.rec(4869).type === 'digest' && h1.rec(4869).verdict === 'verified' && /run ghcr\.io\/seerr-team\/seerr 9014532/.test(factOf(h1.rec(4869), 'image').detail), 'H1: a digest update to 9014532 (digits only) is read as a digest and verified, not a wrong image', h1.rec(4869).why);
  const w2 = world(); for (const p of podsIn(w2, 'media', 'seerr-')) { p.spec.containers[0].image = `ghcr.io/seerr-team/seerr:v3.5.2@sha256:${'1'.repeat(64)}`; p.status.containerStatuses[0].imageID = `ghcr.io/seerr-team/seerr@sha256:${'1'.repeat(64)}`; }
  ok((await tick(w2, { prs: [4869], views: [v] })).rec(4869).failing?.[0]?.class === 'wrong-image', 'H1: another digest is a wrong image');
  ok(V.versionKindOf('digest') === 'digest' && V.versionKindOf('pinDigest') === 'digest' && V.versionKindOf('minor') === 'tag' && V.versionKindOf('minor+digest') === 'either' && V.versionKindOf(null) === 'either', 'H1: the version kind comes from the update type');
  // M1: a target of CronJobs only is exercised by a Job from the new template
  const cjWorld = (jobs, image = 'ghcr.io/example/backup-tool:1.1.0') => {
    const w = world();
    w.ks = { items: [...w.ks.items, { metadata: { name: 'backup-tool', namespace: 'media', generation: 1, labels: { 'kustomize.toolkit.fluxcd.io/name': 'cluster-apps', 'kustomize.toolkit.fluxcd.io/namespace': 'flux-system' } }, spec: { path: './kubernetes/main/apps/media/backup-tool/app', sourceRef: { kind: 'GitRepository', name: 'haynes-ops', namespace: 'flux-system' } },
      status: { observedGeneration: 1, lastAppliedRevision: w.source.status.artifact.revision, lastAttemptedRevision: w.source.status.artifact.revision, conditions: [{ type: 'Ready', status: 'True' }], inventory: { entries: [{ id: 'media_backup-tool_batch_CronJob', v: 'v1' }] } } }] };
    w.pods.media.cronjobs = { items: [{ metadata: { name: 'backup-tool', namespace: 'media' }, spec: { schedule: '0 3 * * *', timeZone: 'America/New_York', jobTemplate: { spec: { template: { spec: { containers: [{ name: 'tool', image }] } } } } }, status: { lastScheduleTime: '2026-11-12T08:00:00Z', lastSuccessfulTime: jobs.filter(j => j.status?.completionTime).map(j => j.status.completionTime).sort().at(-1) } }] };
    w.pods.media.jobs = { items: jobs };
    w.extraCommits = [{ sha: 'b9'.repeat(20), at: '2026-11-13T06:00:00Z', subject: 'fix(container): update image ghcr.io/example/backup-tool to v1.1.0', pr: 9300, author: 'renovate[bot]', files: ['kubernetes/main/apps/media/backup-tool/app/cronjob.yaml'] }];
    w.source.status.artifact.revision = `main@sha1:${'b9'.repeat(20)}`; // Flux fetched it, and the targets applied it
    for (const k of w.ks.items) { k.status.lastAppliedRevision = w.source.status.artifact.revision; k.status.lastAttemptedRevision = w.source.status.artifact.revision; }
    return w;
  };
  const cjView = { number: 9300, state: 'MERGED', title: 'fix(container): update image ghcr.io/example/backup-tool to v1.1.0', author: { login: 'app/renovate' }, mergedAt: '2026-11-13T06:00:00Z', mergedBy: { login: 'app/renovate' }, mergeCommit: { oid: 'b9'.repeat(20) }, labels: [{ name: 'type/minor' }], body: '| Package | Update | Change |\n|---|---|---|\n| ghcr.io/example/backup-tool | minor | `1.0.0` → `1.1.0` |\n', files: [{ path: 'kubernetes/main/apps/media/backup-tool/app/cronjob.yaml' }], changedFiles: 1 };
  const job = (name, made, cond, image = 'ghcr.io/example/backup-tool:1.1.0', completed = cond === 'Complete' ? iso(Date.parse(made) + 14e3) : undefined) => ({ metadata: { name, namespace: 'media', creationTimestamp: made, ownerReferences: [{ kind: 'CronJob', name: 'backup-tool' }] }, spec: { template: { spec: { containers: [{ name: 'tool', image }] } } }, status: { completionTime: completed, conditions: cond ? [{ type: cond, status: 'True', reason: cond === 'Failed' ? 'BackoffLimitExceeded' : undefined }] : [] } });
  const m1a = await tick(cjWorld([job('backup-tool-old', '2026-11-12T08:00:00Z', 'Complete', 'ghcr.io/example/backup-tool:1.0.0')]), { prs: [9300], views: [cjView] });
  ok(m1a.rec(9300).verdict === 'not-yet' && /no Job from the new template since the merge; waiting for its first run \(schedule 0 3 \* \* \* America\/New_York, last scheduled 2026-11-12T08:00:00Z, next 2026-11-14T08:00:00\.000Z\)/.test(factOf(m1a.rec(9300), 'exercised').detail), 'M1: a CronJob not run since the merge is not yet, with its next run', factOf(m1a.rec(9300), 'exercised').detail);
  const m1b = await tick(cjWorld([job('backup-tool-new', '2026-11-13T08:00:00Z', 'Complete')]), { prs: [9300], views: [cjView] });
  ok(m1b.rec(9300).verdict === 'verified' && factOf(m1b.rec(9300), 'exercised').result === 'pass', 'M1: a Job from the new template completed: verified', m1b.rec(9300).why);
  const m1 = await twice(cjWorld([job('backup-tool-old', '2026-11-12T08:00:00Z', 'Complete', 'ghcr.io/example/backup-tool:1.0.0'), job('backup-tool-new', '2026-11-13T08:00:00Z', 'Failed')]), { prs: [9300], views: [cjView] }), m1c = m1.b;
  ok(m1.a.rec(9300).verdict === 'not-yet' && m1c.rec(9300).verdict === 'failed' && m1c.rec(9300).failing[0].class === 'job-failed', 'M1: a Job from the new template failed: failed, on the second read (OP1605)', m1c.rec(9300).why);
  // Story 878: full verifier verdicts on an injected clock. A retained success must
  // prove the last pre-merge run, rather than merely be the only success not pruned.
  const oldImage = 'ghcr.io/example/backup-tool:1.0.0';
  const recent = job('backup-tool-old', '2026-11-13T06:00:00Z', 'Complete', oldImage);
  const failed = job('backup-tool-new', '2026-11-13T06:15:00Z', 'Failed');
  const cronFailure = async (jobs, { mergedAt = '2026-11-13T06:07:00Z', now = T1, status = {}, spec = {}, edit = () => {} } = {}) => {
    const w = cjWorld(jobs), cj = w.pods.media.cronjobs.items[0]; edit(w);
    Object.assign(cj.spec, { schedule: '*/15 * * * *' }, spec);
    Object.assign(cj.status, { lastScheduleTime: '2026-11-13T06:15:00Z' }, status);
    w.extraCommits[0].at = mergedAt;
    const o = { prs: [9300], views: [{ ...cjView, mergedAt }] }, a = await tick(w, { ...o, now });
    return (await tick(w, { ...o, now: now + 900e3, prev: a.memory, doc: a.doc })).rec(9300); // a failed Job counts on the second read
  };
  const cannotExercise = r => r.verdict === 'cannot-tell' && factOf(r, 'exercised').result === 'unreadable' && !(r.failing || []).length;
  // The real case: 38-day-old success on 2026.08.26, a failure on the new template,
  // one retained Job of each kind, and status.lastSuccessfulTime still October 10.
  const stale = job('ytdl-sub-peloton-29859825', '2026-10-10T02:45:00Z', 'Complete', 'ghcr.io/example/backup-tool:2026.08.26', '2026-10-10T02:45:14Z');
  const realFailure = job('ytdl-sub-peloton-29914935', '2026-11-17T06:15:00Z', 'Failed');
  const staleResult = await cronFailure([stale, realFailure], { mergedAt: '2026-11-17T03:56:39Z', now: Date.parse('2026-11-17T06:30:00Z'), status: { lastSuccessfulTime: '2026-10-10T02:45:14Z', lastScheduleTime: '2026-11-17T06:15:00Z' } });
  ok(cannotExercise(staleResult), '878 a: a retained success 38 days old cannot blame the update', staleResult.why);
  ok(/last success: Job ytdl-sub-peloton-29859825, completed 2026-10-10T02:45:14Z/.test(factOf(staleResult, 'exercised').detail), '878 a: cannot tell names the last successful Job and its October 10 completion', staleResult.why);
  const noOld = await cronFailure([failed], { status: { lastSuccessfulTime: recent.status.completionTime } });
  ok(cannotExercise(noOld) && /no successful Job kept/.test(factOf(noOld, 'exercised').detail), '878 b: no old Job kept is unknown, even with lastSuccessfulTime', noOld.why);
  const recentResult = await cronFailure([recent, failed]);
  ok(recentResult.verdict === 'failed' && recentResult.attribution === 'own-regression' && factOf(recentResult, 'exercised').class === 'job-failed', '878 c: success completed after the last scheduled run before the merge, then new failure: own regression', recentResult.why);
  ok(/no later scheduled run before the merge \(next 2026-11-13T06:15:00.000Z\)/.test(factOf(recentResult, 'exercised').detail), '878 c: positive proof names the next schedule after the merge', recentResult.why);
  // story 1605: a Job that failed in a shared outage is judged by when it failed, not by today's checks
  const dated = structuredClone(failed), hit = ['comfyui', 'studio', 'outline']; dated.status.conditions[0].lastTransitionTime = '2026-11-13T06:16:00Z';
  const beside = (from, to_) => cronFailure([recent, dated], { edit: w => { w.ks.items.push(...checked(checkedIds.filter(id => !ksOf(w, id))));
    w.gatusAt = (to, s) => minutes(to, s, 0, (key, name, t) => (hit.includes(name) && iso(t).slice(11, 16) >= from && iso(t).slice(11, 16) <= to_ ? '0' : '1')); } });
  const jobHeld = await beside('06:10', '06:20'), jobOwn = await beside('09:00', '12:59');
  ok(jobHeld.verdict === 'not-yet' && jobHeld.ask_now && factOf(jobHeld, 'exercised').held === 'job-failed' && jobOwn.verdict === 'failed' && jobOwn.failing[0].class === 'job-failed', '1605 g: a Job that failed in a shared outage is held, one that failed before it began is the update\'s own', `${jobHeld.why} | ${jobOwn.why}`);
  const crossing = job('backup-tool-crossing', '2026-11-13T06:00:00Z', 'Complete', oldImage, '2026-11-13T06:08:00Z');
  const crossed = await cronFailure([crossing, failed]);
  ok(cannotExercise(crossed) && /completed 2026-11-13T06:08:00Z/.test(factOf(crossed, 'exercised').detail), '878 d: an old Job running at the merge and completed afterwards is unknown: no success proven by the merge', crossed.why);
  const missingSuccess = await cronFailure([recent, failed], { status: { lastSuccessfulTime: undefined } });
  ok(cannotExercise(missingSuccess) && /lastSuccessfulTime missing/.test(factOf(missingSuccess, 'exercised').detail), '878 e: kept pre-merge success without lastSuccessfulTime is unknown', missingSuccess.why);
  const overlap = job('backup-tool-long', '2026-11-13T05:45:00Z', 'Complete', oldImage, '2026-11-13T06:01:00Z');
  const overlapped = await cronFailure([overlap, failed], { spec: { concurrencyPolicy: 'Forbid' } });
  ok(cannotExercise(overlapped), '878: a long success cannot hide an intervening failed or skipped schedule, even with Forbid', overlapped.why);
  const missingCompletion = structuredClone(recent); delete missingCompletion.status.completionTime;
  ok(cannotExercise(await cronFailure([missingCompletion, failed], { status: { lastSuccessfulTime: recent.status.completionTime } })), '878: missing completion time cannot prove success by the merge');
  ok(cannotExercise(await cronFailure([recent, failed], { status: { lastSuccessfulTime: '2026-11-13T05:45:14Z' } })), '878: lastSuccessfulTime must agree with the retained completion');
  ok(cannotExercise(await cronFailure([recent, failed], { spec: { schedule: 'unreadable' } })), '878: unreadable schedule cannot prove the last pre-merge run');
  ok(cannotExercise(await cronFailure([recent, failed], { spec: { timeZone: 'Unknown/Zone' } })), '878: unreadable time zone cannot prove the last pre-merge run');
  const preMergeRunning = job('backup-tool-still-running', '2026-11-13T06:01:00Z', null, oldImage);
  ok(cannotExercise(await cronFailure([recent, preMergeRunning, failed])), '878: a later pre-merge run still running cannot be hidden by an earlier success');
  const lateOld = job('backup-tool-old-after-merge', '2026-11-13T06:10:00Z', 'Complete', oldImage);
  ok(cannotExercise(await cronFailure([lateOld, failed])), '878: an old-template Job created after the merge cannot establish the pre-merge baseline');
  const lateOldFailure = job('backup-tool-old-failed-after-merge', '2026-11-13T06:10:00Z', 'Failed', oldImage);
  const failedToo = await cronFailure([recent, lateOldFailure, failed]);
  ok(cannotExercise(failedToo) && /old-failed-after-merge\) failed too/.test(factOf(failedToo, 'exercised').detail), '878: a later old-template failure still prevents blaming the update', failedToo.why);
  const backwards = job('backup-tool-bad-time', '2026-11-13T06:00:00Z', 'Complete', oldImage, '2026-11-13T05:59:00Z');
  ok(cannotExercise(await cronFailure([backwards, failed])), '878: completion before creation is inconsistent evidence');
  ok(cannotExercise(await cronFailure([recent, failed], { spec: { schedule: '0 0 1 * *' } })), '878: no next schedule within nextCron\'s search bound leaves the baseline unknown');
  ok(cannotExercise(await cronFailure([recent, failed], { status: { lastScheduleTime: '2026-11-13T06:05:00Z' } })), '878: status naming a later pre-merge run contradicts the retained success');
  const boundary = await cronFailure([recent, failed], { mergedAt: '2026-11-13T06:15:00Z' });
  ok(boundary.verdict === 'failed', '878: a scheduled run exactly at the merge is not a run before it', boundary.why);
  const newerRunning = job('backup-tool-new-running', '2026-11-13T06:30:00Z', null);
  const withRunning = await cronFailure([recent, failed, newerRunning]);
  ok(withRunning.verdict === 'failed' && withRunning.attribution === 'own-regression', '878: a newer running Job does not hide a proven finished failure', withRunning.why);
  const m1d = await tick(cjWorld([], 'ghcr.io/example/backup-tool:1.0.0'), { prs: [9300], views: [cjView] });
  ok(m1d.rec(9300).verdict === 'failed' && m1d.rec(9300).failing[0].class === 'wrong-image', 'M5: a CronJob template naming another version does not pass', m1d.rec(9300).why);
  // OP1600: one of two CronJobs replaced by a later merge: the run of the other one still decides
  const twoCrons = (cond, second = '1.1.0') => {
    const img = 'ghcr.io/example/backup-tool', f = 'kubernetes/main/apps/media/backup-tool/app/cronjob.yaml', hunk = (x, y) => `@@ -9 +9 @@\n-  image: ${img}:${x}\n+  image: ${img}:${y}`;
    const other = (o, name) => { const x = structuredClone(o); x.metadata.name = name; return x; };
    const jobs = [job('backup-tool-old', '2026-11-12T08:00:00Z', 'Complete', `${img}:1.0.0`), job('backup-tool-new', '2026-11-13T08:00:00Z', cond)].map(j => { j.metadata.ownerReferences[0].name = 'backup-two'; return j; });
    const w = cjWorld(jobs, `${img}:2.0.0`), one = w.pods.media.cronjobs.items[0], two = other(one, 'backup-two'); two.spec.jobTemplate.spec.template.spec.containers[0].image = `${img}:${second}`;
    w.pods.media.cronjobs.items.push(two); ksOf(w, 'media/backup-tool').status.inventory.entries.push({ id: 'media_backup-two_batch_CronJob', v: 'v1' });
    w.extraCommits[0].patches = { [f]: `${hunk('1.0.0', '1.1.0')}\n${hunk('1.0.0', '1.1.0')}` };
    return later(w, { sha: 'ba'.repeat(20), at: '2026-11-13T07:00:00Z', subject: 'feat: 2.0.0', pr: 9301, files: [f], patches: { [f]: hunk('1.1.0', '2.0.0') } });
  };
  const cronsOf = async (...a) => (await twice(twoCrons(...a), { prs: [9300], views: [cjView] })).b.rec(9300);
  const cBad = await cronsOf('Failed'), cGood = await cronsOf('Complete'), cHand = await cronsOf('Complete', '2.0.0');
  ok(cBad.verdict === 'failed' && cBad.failing[0].class === 'job-failed' && cBad.attribution === 'cannot-tell-which-change' && !/CronJob media\/backup-tool:/.test(factOf(cBad, 'exercised').detail), 'OP1600: one CronJob replaced, the other one failed its run on the update: failed', cBad.why);
  ok(cGood.verdict === 'replaced' && factOf(cGood, 'exercised').result === 'pass' && /backup-two/.test(factOf(cGood, 'exercised').detail), 'OP1600: one CronJob replaced, the other one ran well: closed after it was judged', `${cGood.verdict} ${factOf(cGood, 'exercised').detail}`);
  ok(cHand.failing?.[0]?.class === 'wrong-image', 'OP1600: the other CronJob moved by hand while main still names the update: a wrong image', cHand.why);
  const wj = cjWorld([]); wj.fail = { jobs: true };
  ok((await tick(wj, { prs: [9300], views: [cjView] })).rec(9300).verdict === 'cannot-tell', 'M1: Jobs unreadable is cannot tell');
  // M2: two reads must be at least min_stable_seconds apart
  const a = await tick(world(), { prs: [4869] }), b = await tick(world(), { prs: [4869], now: T1 + 1000, prev: a.memory, doc: a.doc });
  ok(b.rec(4869).verdict === 'not-yet' && /recorded at .*, 1 s ago; they are read again at least 600 s after that/.test(factOf(b.rec(4869), 'stable').detail), 'M2: two reads a second apart are not yet, saying how long ago the pods were recorded', factOf(b.rec(4869), 'stable').detail);
  const same = await tick(world(), { prs: [4869], now: T1, prev: a.memory, doc: a.doc });
  ok(same.rec(4869).verdict === 'cannot-tell' && factOf(same.rec(4869), 'stable').result === 'waiting' && factOf(same.rec(4869), 'app-check').result === 'unreadable', 'M5: no stability within the same tick');
  // M3: attribution by container, nodes, Prometheus restarts
  const side = w => { for (const p of podsIn(w, 'ai', 'piper-')) { p.spec.containers.push({ name: 'exporter', image: 'ghcr.io/example/exporter:1' }); p.status.containerStatuses.push({ name: 'exporter', ready: true, restartCount: 0, state: { running: {} } }); } };
  const wc = world(); side(wc); podsIn(wc, 'ai', 'piper-')[0].status.containerStatuses[1].state = { waiting: { reason: 'CrashLoopBackOff' } };
  const rc = await tick(wc, { prs: [4870] });
  ok(rc.rec(4870).verdict === 'cannot-tell' && /container exporter is CrashLoopBackOff.*not one of the update's containers/.test(factOf(rc.rec(4870), 'pods').detail), 'M3: a crash loop of another container in the pod is cannot tell, named', rc.rec(4870).why);
  const wr = world(); side(wr); const wr2 = structuredClone(wr); podsIn(wr2, 'ai', 'piper-')[0].status.containerStatuses[1].restartCount = 2;
  const rr = (await twice(wr, { prs: [4870] }, wr2)).b;
  ok(rr.rec(4870).verdict === 'cannot-tell' && /container exporter restarted: 0 at .*, 2 now \(not one of the update's containers/.test(factOf(rr.rec(4870), 'stable').detail), 'M3: a restart of another container is cannot tell, named', rr.rec(4870).why);
  const wk = world(); placePods(wk, 'ai', 'piper-', 'talosw09'); wk.nodes = { items: [{ metadata: { name: 'talosw09' }, status: { conditions: [{ type: 'Ready', status: 'Unknown' }] } }] };
  const wk2 = structuredClone(wk); { const p = podsIn(wk2, 'ai', 'piper-')[0]; p.status.conditions = [{ type: 'Ready', status: 'False' }]; p.status.containerStatuses[0].ready = false; }
  const rk = (await twice(wk, { prs: [4870] }, wk2)).b;
  ok(rk.rec(4870).verdict === 'cannot-tell' && /its node talosw09 is not Ready: cannot tell/.test(factOf(rk.rec(4870), 'stable').detail), 'M3: a recorded pod not Ready on a node that is not Ready is cannot tell', rk.rec(4870).why);
  const restartAlert = w => w.alerts.data.alerts.push({ labels: { alertname: 'OOMKilled', severity: 'critical', namespace: 'media', pod: seerrPod }, state: 'firing', activeAt: '2026-11-13T10:00:30Z' });
  const wpr = world(); wpr.promStart = '2026-11-13T10:00:00Z'; restartAlert(wpr);
  const rpr = await tick(wpr, { prs: [4869] });
  ok(rpr.rec(4869).verdict === 'cannot-tell' && /within 300 s of Prometheus's start at 2026-11-13T10:00:00\.000Z, after the merge: cannot tell it from the restart/.test(factOf(rpr.rec(4869), 'alerts').detail), 'M3: an alert that starts 30 s after a Prometheus restart is cannot tell, not new', factOf(rpr.rec(4869), 'alerts').detail);
  const wps = world(); wps.promStart = null; restartAlert(wps);
  ok((await tick(wps, { prs: [4869] })).rec(4869).verdict === 'cannot-tell', 'M3: with Prometheus\'s start unreadable a new alert is cannot tell');
  // M4: a Pending pod is cannot tell with the scheduler's reason
  const wpe = world(); { const p = podsIn(wpe, 'media', 'seerr-')[0]; p.status.phase = 'Pending'; p.status.conditions = [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/9 nodes are available: insufficient memory' }]; }
  const rpe = await tick(wpe, { prs: [4869] });
  ok(rpe.rec(4869).verdict === 'cannot-tell' && /Pending: Unschedulable: 0\/9 nodes are available/.test(factOf(rpe.rec(4869), 'pods').detail), 'M4: a Pending pod is cannot tell with the scheduler\'s reason', rpe.rec(4869).why);
  const wcc = world(); podsIn(wcc, 'media', 'seerr-')[0].status.containerStatuses[0].state = { waiting: { reason: 'CreateContainerConfigError' } };
  const rcc = await tick(wcc, { prs: [4869] });
  ok(rcc.rec(4869).verdict === 'not-yet' && /CreateContainerConfigError.*since .*fails if it still holds 600 s after that/.test(factOf(rcc.rec(4869), 'pods').detail), 'M4: a start error on the first read is not yet, saying since when', rcc.rec(4869).why);
  // M5: crash loops in init containers are read
  const wi = world(); { const p = podsIn(wi, 'ai', 'piper-')[0]; p.spec.initContainers = [{ name: 'fetch-voices', image: 'ghcr.io/example/fetch:1' }]; p.status.initContainerStatuses = [{ name: 'fetch-voices', ready: false, restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } } }]; }
  const ri = await tick(wi, { prs: [4870] });
  ok(ri.rec(4870).verdict === 'cannot-tell' && /init container fetch-voices is CrashLoopBackOff/.test(factOf(ri.rec(4870), 'pods').detail), 'M5: a crash loop in an init container is read (another container: cannot tell)', ri.rec(4870).why);
  // M5: stability is not read when the image fails
  const wf = world(); const wf2 = structuredClone(wf); for (const p of podsIn(wf2, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/seerr-team/seerr:v3.5.1';
  const rf = (await twice(wf, { prs: [4869] }, wf2)).b;
  ok(rf.rec(4869).verdict === 'failed' && factOf(rf.rec(4869), 'stable').result === 'waiting' && /read once the image, the rollout and the pods pass/.test(factOf(rf.rec(4869), 'stable').detail), 'M5: stability is not read when the image fails', factOf(rf.rec(4869), 'stable').detail);
  // L5: an image used only in an init container is found; a native sidecar's restarts count
  const wl5 = world(); { const p = podsIn(wl5, 'ai', 'piper-')[0]; p.spec.initContainers = [{ name: 'piper-init', image: 'rhasspy/wyoming-piper:2.5.3', restartPolicy: 'Always' }]; p.status.initContainerStatuses = [{ name: 'piper-init', ready: true, restartCount: 0, imageID: 'x', state: { running: {} } }]; p.spec.containers[0].image = 'ghcr.io/example/other:1'; }
  const wl52 = structuredClone(wl5); podsIn(wl52, 'ai', 'piper-')[0].status.initContainerStatuses[0].restartCount = 1;
  const l5a = (await twice(wl5, { prs: [4870] })).b;
  ok(l5a.rec(4870).verdict === 'verified' && /1 container\(s\) in ai\/piper run rhasspy\/wyoming-piper 2\.5\.3/.test(factOf(l5a.rec(4870), 'image').detail), 'L5: an image used only in an init container (a native sidecar) is found', factOf(l5a.rec(4870), 'image').detail);
  const l5c = await twice(wl5, { prs: [4870] }, wl52), l5b = await tick(wl52, { prs: [4870], now: T3, prev: l5c.b.memory, doc: l5c.a.doc });
  ok(l5b.rec(4870).failing?.[0]?.class === 'restart-growth' && /container piper-init restarted/.test(factOf(l5b.rec(4870), 'stable').detail), 'L5: a native sidecar of the update that restarts fails as restart growth', l5b.rec(4870).why);
  // N3: a restart on a node that rebooted, or that was not Ready since the record, is not the update's
  const reboot = (boot, since) => { const w = world(); w.nodes = { items: [READY_NODE('talosw01', boot, since), READY_NODE('talosw02')] }; podsIn(w, 'ai', 'piper-')[0].status.containerStatuses[0].restartCount = 1; return w; };
  const nb1 = await tick(world(), { prs: [4870] });
  const nb2 = await tick(reboot('boot-2'), { prs: [4870], now: T2, prev: nb1.memory, doc: nb1.doc });
  ok(nb2.rec(4870).verdict === 'not-yet' && /container app restarted: 0 at .*, 1 now, on node talosw01, which rebooted \(its boot id changed\): not the update's; the pods are recorded again/.test(factOf(nb2.rec(4870), 'stable').detail), 'N3: a restart on a node whose boot id changed is recorded again, not failed', nb2.rec(4870).why);
  const nb3 = await tick(reboot('boot-2'), { prs: [4870], now: T3, prev: nb2.memory, doc: nb1.doc });
  ok(nb3.rec(4870).verdict === 'verified', 'N3: after the node reboot the new record soaks and verifies', nb3.rec(4870).why);
  const nr2 = await tick(reboot('boot-1', iso(T1 + 300e3)), { prs: [4870], now: T2, prev: nb1.memory, doc: nb1.doc });
  ok(nr2.rec(4870).verdict === 'not-yet' && /which was not Ready since the record/.test(factOf(nr2.rec(4870), 'stable').detail), 'N3: a restart on a node that was not Ready since the record is recorded again', nr2.rec(4870).why);
  const wnn = reboot('boot-1'); wnn.nodes = null;
  ok((await tick(wnn, { prs: [4870], now: T2, prev: nb1.memory, doc: nb1.doc })).rec(4870).verdict === 'cannot-tell', 'N3: a restart whose node cannot be read is cannot tell');
  // N3: once stable has passed it stays passed for the item (an item judged again, here a named PR)
  const sp2 = (await twice(world(), { prs: [4870] })).b;
  const wl3 = world(); podsIn(wl3, 'ai', 'piper-')[0].status.containerStatuses[0].restartCount = 5;
  const sp3 = await tick(wl3, { prs: [4870], now: T3, prev: sp2.memory, doc: sp2.doc });
  ok(sp2.rec(4870).verdict === 'verified' && sp3.rec(4870).verdict === 'verified' && /passed at .*; not read again: health after the soak is the alerting's business/.test(factOf(sp3.rec(4870), 'stable').detail), 'N3: stable passed stays passed; a later restart is the alerting\'s business', sp3.rec(4870).why);
  // L-b: a CronJob template whose version cannot be read for an update of unknown type is unreadable, not a wrong image
  const lbView = { ...cjView, labels: [], body: '| Package | Update | Change |\n|---|---|---|\n| ghcr.io/example/backup-tool |  | `1234abc` → `abcd123` |\n' };
  const lb = await tick(cjWorld([], 'ghcr.io/example/backup-tool:1.1.0'), { prs: [9300], views: [lbView] });
  ok(lb.rec(9300).verdict === 'cannot-tell' && /the version CronJob media\/backup-tool names .*either update/.test(factOf(lb.rec(9300), 'image').detail), 'L-b: an unknown-type update and a tag-only template: cannot tell, not a wrong image', lb.rec(9300).why);
  // L-c: the newest finished Job decides; a running newer one does not hide it; failing before the merge; suspended
  const running = job('backup-tool-newer', '2026-11-13T09:00:00Z', null);
  const lc1 = await tick(cjWorld([job('backup-tool-new', '2026-11-13T08:00:00Z', 'Complete'), running]), { prs: [9300], views: [cjView] });
  ok(lc1.rec(9300).verdict === 'verified' && /backup-tool-new from the new template completed/.test(factOf(lc1.rec(9300), 'exercised').detail), 'L-c: a newer Job still running does not hide the finished one', lc1.rec(9300).why);
  const lc2 = await tick(cjWorld([job('backup-tool-old', '2026-11-12T08:00:00Z', 'Failed', 'ghcr.io/example/backup-tool:1.0.0'), job('backup-tool-new', '2026-11-13T08:00:00Z', 'Failed')]), { prs: [9300], views: [cjView] });
  ok(lc2.rec(9300).verdict === 'cannot-tell' && /failed too: it was failing before the merge/.test(factOf(lc2.rec(9300), 'exercised').detail), 'L-c: a new Job that fails where the old template failed too is cannot tell', lc2.rec(9300).why);
  const wsus = cjWorld([]); wsus.pods.media.cronjobs.items[0].spec.suspend = true;
  const lc3 = await tick(wsus, { prs: [9300], views: [cjView] });
  ok(lc3.rec(9300).verdict === 'cannot-tell' && /is suspended: no run comes until someone resumes it/.test(factOf(lc3.rec(9300), 'exercised').detail) && !/next /.test(factOf(lc3.rec(9300), 'exercised').detail), 'L-c: a suspended CronJob says suspended, not a next run', lc3.rec(9300).why);
  // L-h: a Job from the new template made before the merge does not count
  const lh = await tick(cjWorld([job('backup-tool-early', '2026-11-13T05:00:00Z', 'Complete')]), { prs: [9300], views: [cjView] });
  ok(lh.rec(9300).verdict === 'not-yet' && /no Job from the new template since the merge/.test(factOf(lh.rec(9300), 'exercised').detail), 'L-h: a Job made before the merge does not count', lh.rec(9300).why);
  // L-e: a record forgotten because the history no longer holds it is named in the summary
  const ghost = JSON.stringify({ schema: 'haynes.upgrade-verify/v1', since: null, items: { 'renovate-pr:000000000000000000000abc': { pr: 4000, merged_at: '2026-11-12T00:00:00Z', verdict: 'not-yet', final: false } }, done: {} });
  const fg = await tick(world(), { prs: [4869], prev: ghost });
  ok(fg.summary.forgotten?.some(x => x.pr === 4000 && /no longer holds it/.test(x.why)) && /forgotten #4000/.test(V.verifyLine(fg.summary)), 'L-e: a record the history no longer holds is named when it is forgotten', JSON.stringify(fg.summary.forgotten));
  // L-g, L-h: the time budget inside the commit-range read, and before it
  const budgetRun = async (stepMs, startLeftMs, deps0) => {
    const w = world(); let t = T1; const f = fake(w);
    const run = (cmd, argv, o) => { t += stepMs; return f.run(cmd, argv, o); };
    const r = await V.verifyPhase({ rules, run, repo: REPO, now: T1, startedAt: T1 - (150e3 - startLeftMs), clock: () => t, onlyPrs: PRS, deps: { doc: V.docOf(views(PRS), { repo: REPO, rules, at: iso(T1) }), alertSubject: N.alertSubject, getJson: gjOf(w), ...deps0 } });
    return { r, calls: f.calls };
  };
  const inRange = await budgetRun(5e3, 12e3, { ks: fx.ks, hr: fx.hr, source: fx.source });
  ok(/before the end of the commit-range read \(it stopped inside the read\)/.test(inRange.r.summary.why_not) && inRange.r.memory === null && inRange.calls.filter(c => /commits\//.test(c)).length <= 2, 'L-g: the budget runs out inside the range read: it stops there, judges nothing, keeps the memory', `${inRange.r.summary.why_not} ${inRange.calls.length}`);
  const beforeRange = await budgetRun(130e3, 120e3, { hr: fx.hr, source: fx.source });
  ok(/before reading the commits on main/.test(beforeRange.r.summary.why_not) && !beforeRange.calls.some(c => /compare/.test(c)), 'L-h: the budget used by the Flux read stops it before the range read starts', beforeRange.r.summary.why_not);
  ok(V.nextCron('*/15 1-5 * * *', 'America/New_York', Date.parse('2026-11-13T10:50:00Z')) === '2026-11-14T06:00:00.000Z' && V.nextCron('bad', 'UTC', 0) === null, 'nextCron: the lane\'s own schedule; an expression it cannot read is null');
}

// ── 10. the image and version readers ──────────────────────────────────────────────────
{
  const p = V.parseImage('docker.io/library/traefik:v3.7.18@sha256:' + 'a'.repeat(64));
  ok(p.repo === 'traefik' && p.tag === 'v3.7.18' && p.digest === `sha256:${'a'.repeat(64)}`, 'parseImage: docker.io/library dropped, tag and digest read');
  ok(V.parseImage('registry.example:5000/x/y').tag === null && V.parseImage('registry.example:5000/x/y').repo === 'registry.example:5000/x/y', 'parseImage: a registry port is not a tag');
  ok(V.normRepo('rhasspy/wyoming-piper') === V.parseImage('docker.io/rhasspy/wyoming-piper:2.5.3').repo, 'normRepo: a Docker Hub short name matches its docker.io form');
  ok(V.versionMatches({ tag: 'v3.5.2' }, 'v3.5.2', 'tag') === true && V.versionMatches({ tag: '3.5.2' }, 'v3.5.2', 'tag') === true && V.versionMatches({ tag: '3.5.1' }, '3.5.2', 'tag') === false, 'versionMatches: tags, a leading v ignored');
  ok(V.versionMatches({ tag: '0.2.0', digest: `sha256:${'d4'.repeat(32)}` }, 'd4d4d4d', 'digest') === true && V.versionMatches({ tag: '0.2.0', image_id: `x@sha256:${'e5'.repeat(32)}` }, 'd4d4d4d', 'digest') === false && V.versionMatches({ tag: '0.2.0' }, 'd4d4d4d', 'digest') === null, 'versionMatches: a digest update compares the digest; none to read is cannot tell');
  ok(V.versionMatches({ tag: '9014532', digest: null }, '9014532', 'digest') === null && V.versionMatches({ tag: '1.0.0' }, '9014532', 'either') === null && V.versionMatches({ tag: '1.0.0' }, 'v1.0.0', 'either') === true, 'versionMatches: a digest update never matches by tag; an unknown type matches by either reading');
  ok(V.versionMatches({ tag: null }, '1.0.0') === null && V.versionMatches({ tag: '1.0.0' }, null) === null, 'versionMatches: no tag or no version is cannot tell');
  ok(V.inventoryOf({ status: {} }) === null && V.inventoryOf({ status: { inventory: { entries: [{ id: 'media_seerr_apps_Deployment' }, { id: '_x_rbac.authorization.k8s.io_ClusterRole' }] } } }).map(e => `${e.ns}/${e.name}/${e.group}/${e.kind}`).join() === 'media/seerr/apps/Deployment,/x/rbac.authorization.k8s.io/ClusterRole', 'inventoryOf: Flux ids, cluster-scoped ones too');
  ok(V.buildOf(null, 'x') === null && V.buildOf([], 'x').state === 'none' && V.buildOf([{ path: 'x', status: 'completed', conclusion: 'success', created_at: '1', updated_at: '2026-01-01T00:00:00Z' }], 'x').state === 'success', 'buildOf: the build run for a commit');
}

// ── 12. story 1600: older failures, versions a later merge replaced, idle runners ────────────
{
  const OWN = { own: true, cfg: { write_history_events: true } };
  const reverts = r => r.events.some(e => e.type === 'verification-failed');
  // a. #5523: a Kustomization of the target that failed long before the merge
  const seerr = 'media/seerr', a0 = await twice(withOlder(world(), seerr), { prs: [4869], ...OWN });
  const a1 = a0.b.rec(4869), said = factOf(a1, 'applied');
  ok(a1.verdict === 'verified' && !reverts(a0.a) && !reverts(a0.b), '1600 a: a Kustomization that failed before the merge for the same reason does not fail the update', a1.why);
  ok(said.result === 'pass' && /^failing since before the merge: Kustomization dev-env-system\/dev-env-h7-metadata-audit: the same manifests failed the same health check since 2026-10-13T21:06:38Z \(Job dev-env-system\/dev-env-h7-metadata-audit-1013a, failed at 2026-10-13T21:06:34Z\); media\/seerr applied/.test(said.detail), '1600 a: the applied fact names the older failure first', said.detail);
  const after = '2026-11-13T03:30:00Z', real = fz.older.ks.status.history[0];
  const names = (k, list) => { for (const c of k.status.conditions) c.message = c.message.replace(/\[.*\]/, `[${list}]`); };
  const jobText = "Job/dev-env-system/dev-env-h7-metadata-audit-1013a status: 'Failed'";
  for (const [what, edit] of [
    ['began failing after the merge', (k, j) => { k.status.history[0].firstReconciled = after; j.status.conditions[1].lastTransitionTime = after; }],
    ['has new manifests since the merge', k => { k.status.history = [{ ...k.status.history[0], digest: `sha256:${'1'.repeat(64)}`, firstReconciled: after }, { ...real, lastReconciled: '2026-11-13T03:00:00Z' }]; }],
    ['fails for another reason since the merge', k => { k.status.history = [{ ...k.status.history[0], lastReconciledStatus: 'ReconciliationFailed', firstReconciled: after }, { ...real, lastReconciled: '2026-11-13T03:00:00Z' }]; for (const c of k.status.conditions) if (c.status === 'False') c.reason = 'ReconciliationFailed'; }],
    ['fails before the health check, which the history does not record', k => { for (const c of k.status.conditions) if (c.status === 'False') c.reason = 'BuildFailed'; }],
    ['fails to apply since long ago, not in its health check', k => { k.status.history[0].lastReconciledStatus = 'ReconciliationFailed'; for (const c of k.status.conditions) if (c.status === 'False') c.reason = 'ReconciliationFailed'; }],
    ['was healthy in between', k => { k.status.history.push({ ...real, lastReconciledStatus: 'ReconciliationSucceeded', lastReconciled: after }); }],
    ['was last recorded at another revision than the attempted one', k => { k.status.history[0].metadata.revision = `main@sha1:${'2'.repeat(40)}`; }],
    ['has a second failing part', k => names(k, `${jobText}, Deployment/media/seerr status: 'InProgress'`)],
    ['names no failing part', k => names(k, '')],
    ['names something else than a Job', k => names(k, "Deployment/media/seerr status: 'Failed'")],
    ['has its Job made again after the merge', (k, j) => { j.status.conditions[1].lastTransitionTime = after; }],
    ['has a Job that is gone', (k, j, w) => { w.pods['dev-env-system'].jobs.items = []; }],
    ['has no history', k => { delete k.status.history; }],
  ]) {
    const r = await twice(withOlder(world(), seerr, edit), { prs: [4869], ...OWN });
    const rec = r.b.rec(4869);
    ok(rec.verdict === 'failed' && rec.failing[0].class === 'not-applied' && rec.attribution === 'own-regression' && reverts(r.b), `1600 a: a Kustomization that ${what} still fails the update`, rec.why);
  }
  // proved, but not to the end: cannot tell, and nothing is owed
  const second = { apiVersion: 'batch/v1', kind: 'Job', name: 'two', namespace: 'dev-env-system' };
  const alsoFailed = (k, j, w) => { const b = structuredClone(j); b.metadata.name = 'two'; b.status.conditions[1].lastTransitionTime = after; w.pods['dev-env-system'].jobs.items.push(b); k.spec.healthChecks.push(second); };
  for (const [what, says, edit] of [
    ['the Jobs cannot be read on either tick', /when Job dev-env-system\/dev-env-h7-metadata-audit-1013a failed \(Jobs in dev-env-system could not be read\)/, (k, j, w) => { w.fail = { jobs: true }; }],
    ['its health check also reads a Job that it does not name, which failed after the merge', /whether anything else of it fails/, alsoFailed],
    ['its health check also reads a Deployment', /whether anything else of it fails/, k => { k.spec.healthChecks.push({ ...second, kind: 'Deployment' }); }],
    ['its health check waits for everything it applies', /whether anything else of it fails/, k => { k.spec.wait = true; }],
    ['its health check also reads another kind of the Job\'s name', /whether anything else of it fails/, k => { k.spec.healthChecks.push({ ...k.spec.healthChecks[0], kind: 'Deployment' }); }],
    ['it lists no health check any more', /whether anything else of it fails/, k => { delete k.spec.healthChecks; }],
  ]) {
    const r = await twice(withOlder(world(), seerr, edit), { prs: [4869], ...OWN }), rec = r.b.rec(4869), f = factOf(rec, 'applied');
    ok(rec.verdict === 'cannot-tell' && f.result === 'unreadable' && says.test(f.detail) && !r.a.events.length && !r.b.events.length, `1600 a: cannot tell, and no revert, when ${what}`, `${rec.verdict} ${f.detail}`);
  }
  const both = withOlder(world(), seerr), own = ksOf(both, seerr);
  own.status.lastAppliedRevision = `main@sha1:${fx.oldest_commit.sha}`; own.status.conditions = [{ type: 'Ready', status: 'False', reason: 'ReconciliationFailed', message: 'dry-run failed' }];
  const bothRec = (await twice(both, { prs: [4869] })).b.rec(4869);
  ok(bothRec.verdict === 'failed' && /Kustomization media\/seerr attempted/.test(bothRec.why + factOf(bothRec, 'applied').detail), '1600 a: an older failure does not hide a new one beside it', factOf(bothRec, 'applied').detail);

  // b. #5166: a later merge on main put another version in place
  const file = 'kubernetes/main/apps/media/seerr/app/helmrelease.yaml', repo = 'ghcr.io/seerr-team/seerr', to = views([4869])[0].body.match(/→ `([^`]+)`/)?.[1] ?? 'v3.5.2';
  const bump = (x, y) => `@@ -20,6 +20,7 @@ spec:\n           app:\n             image:\n               repository: ${repo}\n-              tag: ${x}\n+              # why\n+              tag: ${y}\n             env:`;
  const c = (n, patch, more = {}) => ({ sha: String(n).repeat(40), at: iso(T1 - 3600e3 + n * 60e3), subject: `feat: change ${n}`, pr: 9000 + n, files: [file], patches: { [file]: patch }, ...more });
  const runs = (w, version) => { w.merge = { [file]: bump('v3.5.1', to) }; for (const p of podsIn(w, 'media', 'seerr-')) p.spec.containers[0].image = `${repo}:${version}`; return w; };
  const b1 = await tick(runs(later(world(), c(5, bump(to, 'v4.0.0')), c(6, '@@ -40,3 +40,3 @@\n-  replicas: 0\n+  replicas: 1')), 'v4.0.0'), { prs: [4869], ...OWN });
  const r1 = b1.rec(4869), i1 = factOf(r1, 'image');
  ok(r1.verdict === 'replaced' && r1.final && !r1.needs_person && i1.result === 'not-applicable' && !i1.class && new RegExp(`${to} was replaced by v4\\.0\\.0 \\(55555555 #9005, a later merge on main\\)`).test(i1.detail), '1600 b: a version that a later merge on main replaced closes as replaced', `${r1.verdict} ${i1.detail}`);
  ok(r1.replaced_by?.[0]?.to === 'v4.0.0' && r1.replaced_by?.[0]?.pr === 9005 && b1.summary.verdicts.replaced?.includes(4869) && !b1.summary.verdicts.failed.length && /replaced #4869/.test(V.verifyLine(b1.summary)) && /REPLACED at/.test(b1.table), '1600 b: the record, the count, the line and the table say replaced', V.verifyLine(b1.summary));
  const p1 = planWith(b1.doc, b1.events, iso(T1));
  ok(b1.events.length === 1 && b1.events[0].type === 'escalated' && b1.events[0].class === 'replaced' && p1.ok && stateOf(p1.doc, b1.events[0].item_id) === 'escalated', '1600 b: on the lane\'s own merge it is a legal event for a person, never a failed one, so no revert is owed', JSON.stringify(b1.events));
  const practised = () => { const w = runs(later(world(), c(5, bump(to, 'v4.0.0'))), 'v4.0.0'); w.installed = [{ sha: '9'.repeat(40), at: '2026-11-13T03:00:00Z' }]; return w; };
  const first = await tick(practised(), { prs: [4869], onlyPrs: null }), again = await tick(practised(), { prs: [4869], onlyPrs: null, now: T2, prev: first.memory });
  ok(first.rec(4869).verdict === 'replaced' && first.rec(4869).practice && first.events.length === 0 && !again.summary.evaluated.includes(4869) && again.summary.kept_final === 1, '1600 b: a replaced practice merge is closed: no event, and the next tick does not judge it again', JSON.stringify([again.summary.evaluated, again.summary.kept_final]));
  for (const [what, w] of [
    ['no later merge set it', runs(later(world(), c(5, '@@ -40,3 +40,3 @@\n-  replicas: 0\n+  replicas: 1')), 'v4.0.0')],
    ['the later merge set another version than the running one', runs(later(world(), c(5, bump(to, 'v4.0.0'))), 'v3.9.9')],
    ['the app never left the version before the update', runs(later(world(), c(5, bump(to, 'v4.0.0'))), 'v3.5.1')],
    ['a person took the update back: the later merge set the version before it', runs(later(world(), c(5, bump(to, 'v3.5.1'))), 'v3.5.1')],
    ['main put the update back in a patch that shows no repository', runs(later(world(), c(5, bump(to, 'v4.0.0')), c(6, `@@ -24,3 +24,3 @@\n               # a long comment\n-              tag: v4.0.0\n+              tag: ${to}\n             env:`)), 'v4.0.0')],
    ['main put the update back in a patch that shows only another image', runs(later(world(), c(5, bump(to, 'v4.0.0')), c(6, `@@ -20,7 +20,7 @@\n           side:\n             image:\n               repository: ghcr.io/example/other\n           app:\n             image:\n-              tag: v4.0.0\n+              tag: ${to}`)), 'v4.0.0')],
    ['the patch of the update itself cannot be read', Object.assign(runs(later(world(), c(5, bump(to, 'v4.0.0'))), 'v4.0.0'), { merge: {} })],
    ['main put the update back after the later merge', runs(later(world(), c(5, bump(to, 'v4.0.0')), c(6, bump('v4.0.0', to))), 'v4.0.0')],
    ['the later merge did not take the update\'s version out', runs(later(world(), c(5, bump('v1.0.0', 'v4.0.0'))), 'v4.0.0')],
    ['the later merge changed another image', runs(later(world(), c(5, bump(to, 'v4.0.0').replace(repo, 'ghcr.io/example/other'))), 'v4.0.0')],
    ['the later merge pinned another digest', runs(later(world(), c(5, bump(to, `v4.0.0@sha256:${'a'.repeat(64)}`))), `v4.0.0@sha256:${'b'.repeat(64)}`)],
    ['the newest later merge cannot be read', runs(later(world(), c(5, bump(to, 'v4.0.0')), c(6, undefined)), 'v4.0.0')],
    ['more than 10 later merges changed the file', runs(later(world(), c(5, bump(to, 'v4.0.0')), ...Array.from({ length: 10 }, (_, i) => c(i % 10, '@@ -40 +40 @@\n-  a: 0\n+  a: 1', { sha: `${i}e`.repeat(20) }))), 'v4.0.0')],
    ['GitHub gives no patch', runs(later(world(), c(5, undefined)), 'v4.0.0')],
    ['GitHub does not answer', runs(Object.assign(later(world(), c(5, bump(to, 'v4.0.0'))), { fail: { log: true } }), 'v4.0.0')],
    ['the later merge changed another file', runs(later(world(), c(5, bump(to, 'v4.0.0'), { files: ['kubernetes/main/apps/media/seerr/app/other.yaml'], patches: { 'kubernetes/main/apps/media/seerr/app/other.yaml': bump(to, 'v4.0.0') } })), 'v4.0.0')],
  ]) {
    const r = (await tick(w, { prs: [4869], ...OWN })).rec(4869);
    ok(r.verdict === 'failed' && r.failing.some(f => f.class === 'wrong-image') && !r.replaced_by, `1600 b: a wrong image still fails when ${what}`, r.why);
  }
  const unfetched = runs(world(), 'v4.0.0'); unfetched.extraCommits = [c(5, bump(to, 'v4.0.0'))];
  ok((await tick(unfetched, { prs: [4869] })).rec(4869).failing?.[0]?.class === 'wrong-image', '1600 b: a later merge that Flux does not have yet replaced nothing');
  const alone = await tick(runs(world(), 'v3.5.1'), { prs: [4869], ...OWN });
  ok(alone.rec(4869).attribution === 'own-regression' && reverts(alone), '1600 b: a wrong image with no later merge behind it still starts the revert');
  const crash = runs(later(world(), c(5, bump(to, 'v4.0.0'))), 'v4.0.0');
  for (const p of podsIn(crash, 'media', 'seerr-')) { p.metadata.creationTimestamp = iso(T1 - 1800e3); Object.assign(p.status.containerStatuses[0], { ready: false, restartCount: 9, state: { waiting: { reason: 'CrashLoopBackOff' } } }); }
  const cr0 = await tick(crash, { prs: [4869], ...OWN }), cr = await tick(crash, { prs: [4869], ...OWN, now: T2, prev: cr0.memory, doc: cr0.doc }); // two reads (OP1605)
  ok(cr.rec(4869).verdict === 'failed' && cr.rec(4869).attribution === 'cannot-tell-which-change' && !reverts(cr), '1600 b: a crash loop of the newer version is still said, and never reverts the older update', cr.rec(4869).why);
  // a chart that a later merge replaced, through the OCIRepository's tag
  const cfile = views([4873])[0].files[0].path, chartName = V.candidatesOf(V.docOf(views([4873]), { repo: REPO, rules, at: iso(T1) }), { practice: true, since: 0 }).list[0].packages[0].name;
  const oci = (x, y) => ({ [cfile]: `@@ -8,5 +8,5 @@ spec:\n   ref:\n-    tag: ${x}\n+    tag: ${y}\n   url: oci://${chartName}` });
  const charted = () => Object.assign(later(world(), { ...c(5), files: [cfile], patches: oci('42.4.0', '43.0.0') }), { merge: oci('42.3.0', '42.4.0') });
  const move = (w, released = () => '43.0.0', source = () => '43.0.0') => { w.charts = []; for (const h of w.hr.items.filter(x => x.status.history?.[0]?.chartName === 'traefik')) {
    const external = /external/.test(h.metadata.name);
    h.status.history[0].chartVersion = released(external);
    w.charts.push({ metadata: { name: h.spec.chartRef?.name ?? `${h.metadata.namespace}-${h.metadata.name}`, namespace: h.spec.chartRef?.namespace ?? h.metadata.namespace, generation: 1 }, status: { observedGeneration: 1, conditions: [{ type: 'Ready', status: 'True' }], artifact: { revision: `${source(external)}@sha256:${'a'.repeat(64)}` } } });
  } return w; };
  const chartOf = async w => (await tick(w, { prs: [4873] })).rec(4873), ch = await chartOf(move(charted()));
  ok(ch.verdict === 'replaced' && ch.replaced_by?.[0]?.to === '43.0.0', '1600 b: a chart that a later merge replaced closes as replaced', `${ch.why} ${factOf(ch, 'image').detail}`);
  const stale = await chartOf(move(charted(), () => '42.3.0'));
  ok(stale.failing?.[0]?.class === 'wrong-image' && !stale.replaced_by, '1600 b: releases still on the chart from before the update are a wrong image, though the source moved on', factOf(stale, 'image').detail);
  const one = external => (external ? '43.0.0' : '42.4.0'), half = await chartOf(move(charted(), one, one));
  ok(!half.final && factOf(half, 'image').result === 'pass' && factOf(half, 'image').replaced_by?.[0]?.to === '43.0.0' && /traefik-internal runs chart traefik 42\.4\.0/.test(factOf(half, 'image').detail), '1600 b: one of two releases replaced: the other one is judged on', `${half.verdict} ${factOf(half, 'image').detail}`);
  ok((await tick(move(world()), { prs: [4873] })).rec(4873).failing?.[0]?.class === 'wrong-image', '1600 b: a chart on another version with no later merge behind it still fails');
  const behind = await chartOf(move(charted(), () => '43.0.0', () => '44.0.0'));
  ok(behind.failing?.[0]?.class === 'wrong-image' && !behind.replaced_by, '1600 b: a release that does not run what its source has now is no proof, whatever put its chart there', factOf(behind, 'image').detail);

  // the real patches of #5643 and #5647
  const R = fz.replaced, patch = R.later[1].patch, count = sign => Object.entries(Object.groupBy(V.patchPins(patch, sign, V.normRepo(R.package)), x => x.tag)).map(([t, l]) => `${t} x${l.length}`).join();
  ok(count('+') === '18.0.3-slim x4' && count('-') === '17.9.12-slim x3', '1600 b: the real patch of #5643 is read, through a comment line between repository and tag', `${count('+')} ${count('-')}`);
  ok(V.patchPins('@@ -1 +1 @@\n chart: traefik\n-version: 42.4.0\n+version: "43.0.0" # note', '+', 'traefik')[0].tag === '43.0.0' && V.patchPins('@@ -1 +1 @@\n-  - image: a/b:1\n+  - image: a/b:2', '+', 'a/b')[0].tag === '2' && V.patchPins('@@ -1 +1 @@\n+tag: 2', '+', 'a/b')[0].repo === null, '1600 b: a chart version and an image line are read; a tag whose image is not shown belongs to nobody');
  const tied = lines => V.patchPins(`@@ -1 +1 @@\n${lines}`, '+', 'a/b').map(x => x.repo ?? 'nobody').join() || 'another';
  for (const [what, lines, whose] of [
    ['of its own block', ' image:\n   repository: a/b\n+  tag: 2', 'a/b'],
    ['of another hunk', ' repository: a/b\n-tag: 1\n@@ -9 +9 @@\n+tag: 2', 'nobody'],
    ['of the block above', ' one:\n   repository: a/b\n two:\n+  tag: 2', 'nobody'],
    ['of the list entry above', ' - repository: a/b\n+- tag: 2', 'nobody'],
    ['of its own list entry, below the tag', ' - tag: 1\n   repository: c/d\n+- tag: 2\n   repository: a/b', 'a/b'],
    ['of another image in its own block', ' - repository: a/b\n   tag: 1\n - repository: c/d\n+  tag: 2', 'another'],
    ['outside its block', ' url: a/b\n image:\n+  tag: 2', 'nobody'],
  ]) ok(tied(lines) === whose, `1600 b: a tag belongs to the image ${what}`, tied(lines));
  const ref = V.parseImage(R.running), w5166 = { kind: 'Deployment', ns: 'frontend', name: 'openproject-web' };
  const log = [...R.later.map(x => ({ sha: x.sha, pr: x.pr })), { sha: R.merge_commit, pr: 5166 }];
  const ctx = (o = {}) => ({ now: T1, cfg: { min_stable_seconds: 600 }, fileLog: f => (f === R.file ? log : null), patchOf: sha => (sha === R.merge_commit ? R.merge_patch : R.later.find(x => x.sha === sha)?.patch ?? null), pods: () => null, ...o });
  const cand = { type: 'patch', packages: [{ name: R.package, to: R.to }] };
  const u = (pkgs, hits) => ({ hits, crons: [], charts: [], runners: [], pkgs });
  const at = { merge_commit: R.merge_commit, files: [R.file] }, hit = { pkg: cand.packages[0], w: w5166, pod: 'openproject-web-1', container: 'app', image: R.running, ...ref };
  const kept = { ...hit, container: 'before-upgrade', image: `${R.package}:${R.to}`, ...V.parseImage(`${R.package}:${R.to}`) };
  const f5166 = V.factImage(cand, u(cand.packages, [hit, kept]), new Map(), ctx(), {}, {}, at);
  ok(f5166.result === 'pass' && f5166.replaced_by?.[0]?.pr === 5643 && /17\.9\.12-slim was replaced by 18\.0\.3-slim \(73f1e85b #5643, a later merge on main\); 1 place\(s\) still run it/.test(f5166.detail), '1600 b: the real case #5166 is replaced by #5643, but for one init container, which is judged on', f5166.detail);
  ok(V.factImage(cand, u(cand.packages, [hit]), new Map(), ctx(), {}, {}, at).class === 'wrong-image', '1600 b: the same without that container: main names the update in a place that does not run it');
  ok(V.factImage(cand, u(cand.packages, [hit, kept]), new Map(), ctx({ patchOf: sha => (sha === R.later[1].sha ? null : sha === R.merge_commit ? R.merge_patch : R.later[0].patch) }), {}, {}, at).class === 'wrong-image'
    && V.factImage(cand, u(cand.packages, [hit, kept]), new Map(), ctx(), {}, {}, null).class === 'wrong-image', '1600 b: the same facts without the proof, or without the question, are a wrong image');
  // two packages: one replaced, the other judged as ever
  const two = { type: 'patch', packages: [cand.packages[0], { name: 'docker.io/example/other', to: '2.0.0' }] };
  const other = tag => ({ pkg: two.packages[1], w: w5166, pod: 'p', container: 'x', image: `docker.io/example/other:${tag}`, repo: 'example/other', tag, digest: null });
  const good = V.factImage(two, u(two.packages, [hit, kept, other('2.0.0')]), new Map(), ctx(), {}, {}, at), wrong = V.factImage(two, u(two.packages, [hit, kept, other('1.0.0')]), new Map(), ctx(), {}, {}, at);
  const F = (fact, result) => ({ fact, result, detail: 'd' }), none = { complete: true, changes: [] };
  ok(good.result === 'pass' && V.verdictOf([good, F('stable', 'waiting')], none).verdict === 'not-yet' && V.verdictOf([good, F('stable', 'unreadable')], none).verdict === 'cannot-tell' && V.verdictOf([good, F('stable', 'pass')], none).verdict === 'replaced', '1600 b: with one of two packages replaced the rest is judged to the end, and it is never verified');
  const wv = V.verdictOf([wrong], none);
  ok(wrong.result === 'fail' && wrong.class === 'wrong-image' && wv.verdict === 'failed' && wv.attribution === 'cannot-tell-which-change', '1600 b: a wrong second package fails, and a replaced update is never its own regression', wv.why);

  // one update in several places. commits: { file: patch }, the merge first, then the later ones
  const pin = (...pairs) => pairs.map(([x, y]) => `@@ -9,4 +9,4 @@\n image:\n   repository: ${repo}\n-  tag: ${x}\n+  tag: ${y}`).join('\n'), up = ['v3.5.1', 'v3.5.2'], on4 = ['v3.5.2', 'v4.0.0'], on5 = ['v3.5.2', 'v5.0.0'];
  const lab = (places, commits, { type = 'patch', pkg = {}, files = Object.keys(commits[0]), own_image } = {}) => {
    const p = { name: repo, from: 'v3.5.1', to: 'v3.5.2', ...pkg }, id = i => String(i).repeat(40);
    const all = Object.entries(places).map(([name, tag]) => ({ pkg: p, w: { kind: /^cron/.test(name) ? 'CronJob' : 'Deployment', ns: 'media', name }, cj: {}, pod: `${name}-1`, container: 'app', image: `${repo}:${tag}`, ...V.parseImage(`${repo}:${tag}`) }));
    const c = { now: T1, cfg: { min_stable_seconds: 600 }, patchOf: (sha, f) => commits[Number(sha[0])]?.[f] ?? null, fileLog: f => commits.map((x, i) => ({ sha: id(i), pr: 100 + i, has: f in x })).filter(x => x.has).reverse() };
    return V.factImage({ type, packages: [p], own_image }, { hits: all.filter(x => x.w.kind !== 'CronJob'), crons: all.filter(x => x.w.kind === 'CronJob'), charts: [], runners: [] }, new Map(), c, {}, {}, { merge_commit: id(0), files });
  };
  const WHOLE = 'not-applicable', PART = 'pass', BAD = 'fail', many = (n, x) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, pin(x)]));
  const Y = 'kubernetes/main/apps/media/web/app/helmrelease.yaml', Y2 = 'kubernetes/main/apps/media/worker/app/kustomization.yaml', noFrom = { pkg: { from: null } }, D = x => `sha256:${x.repeat(64)}`;
  const newTag = v => `@@ -4,3 +4,3 @@\n images:\n   - name: x\n-    newTag: v3.5.1\n+    newTag: ${v}`;
  for (const [what, want, by, ...input] of [
    // the history does not always hold the version from before the update; the update's own patch does
    ['taken back by a person, the history without the version from before', BAD, '', { web: 'v3.5.1' }, [{ a: pin(up) }, { a: pin(['v3.5.2', 'v3.5.1']) }], noFrom],
    ['taken back with another digest, the history without the version from before', BAD, '', { web: `v3.5.1@${D('c')}` }, [{ a: pin([`v3.5.1@${D('0')}`, 'v3.5.2']) }, { a: pin(['v3.5.2', `v3.5.1@${D('c')}`]) }], noFrom],
    ['one of two apps taken back, the history without the version from before', BAD, '', { web: 'v3.5.1', worker: 'v3.5.2' }, [{ a: pin(up), b: pin(up) }, { a: pin(['v3.5.2', 'v3.5.1']) }], noFrom],
    ['really replaced, the history without the version from before', WHOLE, 'v4.0.0', { web: 'v4.0.0' }, [{ a: pin(up) }, { a: pin(on4) }], noFrom],
    // a form that patchPins does not read is no proof; other files and comments are no place of the update
    ['a second manifest names the update as newTag, its app moved by hand', BAD, '', { web: 'v4.0.0', worker: 'v4.0.0' }, [{ [Y]: pin(up), [Y2]: newTag('v3.5.2') }, { [Y]: pin(on4) }]],
    ['a later merge put the update back as a flow map', BAD, '', { web: 'v4.0.0' }, [{ [Y]: pin(up) }, { [Y]: pin(on4) }, { [Y]: `@@ -9,3 +9 @@\n-image:\n-  repository: ${repo}\n-  tag: v4.0.0\n+image: { repository: ${repo}, tag: v3.5.2 }` }]],
    ['another version as newTag beside it', WHOLE, 'v4.0.0', { web: 'v4.0.0' }, [{ [Y]: pin(up), [Y2]: newTag('v3.5.2-cuda') }, { [Y]: pin(on4) }]],
    ['a Dockerfile, a workflow and comments name the update too', WHOLE, 'v4.0.0', { web: 'v4.0.0' }, [{ [Y]: `${pin(up)}\n@@ -40 +40,2 @@\n+# since v3.5.2\n+  x: 1 # v3.5.2`, 'scripts/x/Dockerfile': '@@ -1 +1 @@\n-ARG V=v3.5.1\n+ARG V=v3.5.2', '.github/workflows/x.yaml': '@@ -1 +1 @@\n-  version-of-x: v3.5.1\n+  version-of-x: v3.5.2' }, { [Y]: pin(on4) }]],
    // only a line of this image at the update's version leaves the update
    ['moved by hand while a later merge moved another place of the image off another version', BAD, '', { web: 'v4.0.0' }, [{ a: pin(up) }, { a: pin(['v3.0.0', 'v4.0.0']) }]],
    ['moved by hand while a later merge took out the same version of an image its patch does not show', BAD, '', { web: 'v4.0.0' }, [{ a: pin(up) }, { a: '@@ -9,3 +9,2 @@\n x: 1\n-  tag: v3.5.2' }, { a: pin(['v3.0.0', 'v4.0.0']) }]],
    ['two apps in two files, one replaced', PART, 'v4.0.0', { web: 'v4.0.0', worker: 'v3.5.2' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }]],
    ['two apps in two files, both replaced', WHOLE, 'v4.0.0', { web: 'v4.0.0', worker: 'v4.0.0' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }, { b: pin(on4) }]],
    ['two apps in two files, each replaced by another version', WHOLE, 'v4.0.0,v5.0.0', { web: 'v4.0.0', worker: 'v5.0.0' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }, { b: pin(on5) }]],
    ['the second app moved by hand to the same version, its file still names the update', BAD, '', { web: 'v4.0.0', worker: 'v4.0.0' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }]],
    ['the second of three apps moved by hand, the third runs the update', BAD, '', { web: 'v4.0.0', worker: 'v4.0.0', third: 'v3.5.2' }, [{ a: pin(up), b: pin(up), c: pin(up) }, { a: pin(on4) }]],
    ['one app replaced, the other on a version nobody set', BAD, '', { web: 'v4.0.0', worker: 'v9.9.9' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }, { b: pin(on5) }]],
    ['one app replaced, the other never left the version before', BAD, '', { web: 'v4.0.0', worker: 'v3.5.1' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }, { b: pin(on4) }]],
    ['one file with two apps, one replaced', PART, 'v4.0.0', { web: 'v4.0.0', worker: 'v3.5.2' }, [{ a: pin(up, up) }, { a: pin(on4) }]],
    ['one file with two apps, the second moved by hand', BAD, '', { web: 'v4.0.0', worker: 'v4.0.0' }, [{ a: pin(up, up) }, { a: pin(on4) }]],
    ['one file with two apps, both replaced by two merges', WHOLE, 'v4.0.0', { web: 'v4.0.0', worker: 'v4.0.0' }, [{ a: pin(up, up) }, { a: pin(on4) }, { a: pin(on4) }]],
    ['two CronJobs, one replaced', PART, 'v4.0.0', { cron1: 'v4.0.0', cron2: 'v3.5.2' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }]],
    ['two CronJobs, both replaced', WHOLE, 'v4.0.0', { cron1: 'v4.0.0', cron2: 'v4.0.0' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4), b: pin(on4) }]],
    ['a CronJob on a version nobody set', BAD, '', { cron1: 'v4.0.0' }, [{ a: pin(up) }]],
    ['an app replaced, a CronJob of the same image on the update', PART, 'v4.0.0', { web: 'v4.0.0', cron1: 'v3.5.2' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }]],
    ['an app on the update, a CronJob of the same image replaced', PART, 'v4.0.0', { web: 'v3.5.2', cron1: 'v4.0.0' }, [{ a: pin(up), b: pin(up) }, { b: pin(on4) }]],
    ['an app replaced, a CronJob of the same image on a version nobody set', BAD, '', { web: 'v4.0.0', cron1: 'v9.9.9' }, [{ a: pin(up), b: pin(up) }, { a: pin(on4) }]],
    ['a file of the same merge that never named this image', WHOLE, 'v4.0.0', { web: 'v4.0.0' }, [{ a: pin(up), b: '@@ -1 +1 @@\n-x: 1\n+x: 2' }, { a: pin(on4) }]],
    ['a file of the merge without a patch', BAD, '', { web: 'v4.0.0' }, [{ a: pin(up), b: undefined }, { a: pin(on4) }]],
    ['a later tag line of an image its patch does not show', BAD, '', { web: 'v4.0.0' }, [{ a: pin(up) }, { a: pin(on4) }, { a: '@@ -9,2 +9,2 @@\n # why\n-  tag: v1\n+  tag: v9' }]],
    ['ten files, all replaced', WHOLE, 'v4.0.0', { web: 'v4.0.0' }, [many(10, up), many(10, on4)]],
    ['eleven files, all replaced', BAD, '', { web: 'v4.0.0' }, [many(11, up), many(11, on4)]],
    ['no files handed in', BAD, '', { web: 'v4.0.0' }, [{ a: pin(up) }, { a: pin(on4) }], { files: null }],
  ]) {
    const f = lab(...input);
    ok(f.result === want && (f.replaced_by || []).map(x => x.to).join() === by && (want !== BAD || f.class === 'wrong-image') && (want === PART) === /1 place\(s\) still run it/.test(f.detail), `1600 b: ${what}: ${want}`, `${f.result} ${f.detail} ${JSON.stringify(f.replaced_by)}`);
  }
  // only a CronJob whose own package was proved to be replaced is left out of the runs to judge
  const cj = (name, tag) => ({ pkg: { name, to: 'v3.5.2' }, ...V.parseImage(`${name}:${tag}`) }), left = by => V.cronsLeft([cj(repo, 'v3.5.2'), cj(repo, 'v4.0.0'), cj('ghcr.io/a/b', 'v4.0.0')], by, 'patch').map(c => `${c.repo.split('/').pop()}:${c.tag}`).join();
  ok(left({}) === 'seerr:v3.5.2,seerr:v4.0.0,b:v4.0.0' && left({ replaced_by: [{ name: repo }] }) === 'seerr:v3.5.2,b:v4.0.0', '1600 b: a CronJob on another version is left out only when that was proved for its own image', `${left({})} ${left({ replaced_by: [{ name: repo }] })}`);
  const stray = lab({ web: 'v3.5.2', cron1: 'v9.9.9' }, [{ a: pin(up), b: pin(up) }, { b: pin(on4) }]);
  ok(stray.result === 'pass' && !stray.replaced_by, '1600 b: an app on the update, a CronJob on a version nobody set: no replacement, so its run is still awaited', stray.detail);
  // the words: a digest is told by its digest, a build of our own image as a build
  const d = x => `3.14-slim@sha256:${x.repeat(64)}`, digests = { type: 'digest', pkg: { from: '0'.repeat(7), to: 'a'.repeat(7) } };
  const dig = lab({ web: d('b') }, [{ a: pin([d('0'), d('a')]) }, { a: pin([d('a'), d('b')]) }], digests), retag = lab({ web: `3.15-slim@sha256:${'c'.repeat(64)}` }, [{ a: pin([d('0'), d('a')]) }, { a: pin([d('a'), `3.15-slim@sha256:${'c'.repeat(64)}`]) }], digests), built = lab({ web: d('b') }, [{ a: pin([d('0'), d('a')]) }, { a: pin([d('a'), d('b')]) }], { ...digests, own_image: true });
  ok(dig.replaced_by?.[0]?.to === 'bbbbbbb' && / aaaaaaa was replaced by bbbbbbb \(/.test(dig.detail) && retag.replaced_by?.[0]?.to === '3.15-slim' && built.replaced_by?.[0]?.to === 'a newer build' && /was replaced by a newer build \(/.test(built.detail), '1600 b: a new digest on the same tag is told by the digest, a new tag by the tag, an own image as a newer build', `${dig.detail} | ${retag.detail} | ${built.detail}`);
  ok(lab({ web: d('0') }, [{ a: pin([d('0'), d('a')]) }, { a: pin([d('a'), d('0')]) }], digests).class === 'wrong-image', '1600 b: the digest from before the update put back is not a replacement');
  const nameless = { type: 'digest', pkg: { from: null, to: 'a'.repeat(7) } }, back = lab({ web: d('0') }, [{ a: pin([d('0'), d('a')]) }, { a: pin([d('a'), d('0')]) }], nameless), on = lab({ web: d('b') }, [{ a: pin([d('0'), d('a')]) }, { a: pin([d('a'), d('b')]) }], nameless);
  ok(back.class === 'wrong-image' && on.replaced_by?.[0]?.to === 'bbbbbbb', '1600 b: nor when the history does not hold it, and a newer digest on the same tag still is one', `${back.detail} | ${on.detail}`);
  ok(lab({ web: d('b') }, [{ [Y]: pin([d('0'), d('a')]), [Y2]: `@@ -4 +4 @@\n-    digest: ${D('0')}\n+    digest: ${D('a')}` }, { [Y]: pin([d('a'), d('b')]) }], digests).class === 'wrong-image', '1600 b: a digest in a form that is not read is no proof either');
  // two Deployments of one file: web replaced, worker on the update and down, then well
  const pair = up => {
    const w = runs(later(world(), c(5, bump(to, 'v4.0.0'))), 'v4.0.0'), dep = structuredClone(w.controllers.deployments.items.find(x => x.metadata.name === 'seerr'));
    w.merge = { [file]: `${bump('v3.5.1', to)}\n${bump('v3.5.1', to)}` };
    hrOf(w, seerr).status.inventory.entries.push({ id: 'media_seerr-worker_apps_Deployment', v: 'v1' });
    dep.metadata.name = 'seerr-worker'; Object.assign(dep.status, { readyReplicas: up, availableReplicas: up }); w.controllers.deployments.items.push(dep);
    for (const p of podsIn(w, 'media', 'seerr-')) {
      const q = structuredClone(p); Object.assign(q.metadata, { name: 'seerr-worker-1', uid: 'u-worker', ownerReferences: [{ kind: 'ReplicaSet', name: `seerr-worker-${q.metadata.labels['pod-template-hash']}` }] });
      q.spec.containers[0].image = `${repo}:${to}`; q.status.containerStatuses[0].ready = !!up; for (const x of q.status.conditions) if (/Ready$/.test(x.type)) x.status = up ? 'True' : 'False';
      w.pods.media.pods.items.push(q);
    }
    return w;
  };
  const down = (await twice(pair(0), { prs: [4869], ...OWN })).b.rec(4869), well = await twice(pair(1), { prs: [4869], ...OWN });
  ok(!down.final && down.verdict !== 'replaced' && factOf(down, 'image').result === 'pass' && factOf(down, 'rollout').result !== 'pass', '1600 b: web replaced, worker 0/1 on the update: the worker is judged on, nothing is final', `${down.verdict} ${factOf(down, 'rollout').detail}`);
  ok(!well.a.rec(4869).final && well.b.rec(4869).verdict === 'replaced' && factOf(well.b.rec(4869), 'stable').result === 'pass', '1600 b: with the worker well it closes only after its second stable read', `${well.a.rec(4869).verdict} ${well.b.rec(4869).why}`);

  // c. #5591: runner pods exist only while a job runs
  const RUN = 'ghcr.io/thaynes43/actions-runner', merge = 'c9'.repeat(20), rfile = 'kubernetes/main/apps/arc-runners/sigo-alumni/app/helmrelease.yaml';
  const rview = { number: 9400, state: 'MERGED', title: `fix(container): update image ${RUN} to 0.1.4`, author: { login: 'app/renovate' }, mergedAt: '2026-11-13T06:00:00Z', mergedBy: { login: 'app/renovate' }, mergeCommit: { oid: merge }, labels: [{ name: 'type/patch' }], body: `| Package | Update | Change |\n|---|---|---|\n| ${RUN} | patch | \`0.1.3\` → \`0.1.4\` |\n`, files: [{ path: rfile }], changedFiles: 1 };
  const arc = (edit = () => {}, ...commits) => {
    const w = world(), h = structuredClone(fz.runners.hr), k = { metadata: { name: 'arc-sigo-alumni', namespace: 'arc-runners', generation: 1 }, spec: { path: './kubernetes/main/apps/arc-runners/sigo-alumni/app', sourceRef: { kind: 'GitRepository', name: 'haynes-ops', namespace: 'flux-system' } },
      status: { observedGeneration: 1, conditions: [{ type: 'Ready', status: 'True' }], inventory: { entries: [{ id: 'arc-runners_arc-sigo-alumni_helm.toolkit.fluxcd.io_HelmRelease', v: 'v2' }] } } };
    w.ks.items.push(k); w.hr.items.push(h); w.pods['arc-runners'] = { pods: { items: [] }, jobs: { items: [] }, cronjobs: { items: [] } };
    later(w, { sha: merge, at: rview.mergedAt, subject: rview.title, pr: 9400, files: [rfile], patches: { [rfile]: `@@ -1 +1 @@\n-image: ${RUN}:0.1.3\n+image: ${RUN}:0.1.4` } }, ...commits);
    edit(w, h, k);
    return w;
  };
  const runner = (state, tag = '0.1.4') => ({ metadata: { name: 'arc-sigo-alumni-x-runner-y', namespace: 'arc-runners', uid: 'r1', creationTimestamp: iso(T1 - 60e3), ownerReferences: [{ kind: 'EphemeralRunner', name: 'arc-sigo-alumni-x-runner-y' }] }, spec: { containers: [{ name: 'runner', image: `${RUN}:${tag}` }] }, status: { phase: 'Pending', containerStatuses: [{ name: 'runner', restartCount: 0, state }] } });
  const judged = async w => (await tick(w, { prs: [9400], views: [rview] })).rec(9400);
  const c1 = await judged(arc());
  ok(c1.verdict === 'verified' && !c1.needs_person && /HelmRelease arc-runners\/arc-sigo-alumni released ghcr\.io\/thaynes43\/actions-runner:0\.1\.4@sha256:ee66f4e4\w+ for runner pods, which exist only while a job runs \(0 now\)/.test(factOf(c1, 'image').detail), '1600 c: an idle runner set is proved from its settled HelmRelease', `${c1.why} ${factOf(c1, 'image').detail}`);
  const c2 = await judged(arc(w => w.pods['arc-runners'].pods.items.push(runner({ running: { startedAt: iso(T1 - 50e3) } }), { ...runner({ waiting: { reason: 'ImagePullBackOff' } }, '0.1.3'), metadata: { ...runner({}).metadata, name: 'old', uid: 'r2' } })));
  ok(c2.verdict === 'verified' && /\(1 now\)/.test(factOf(c2, 'image').detail), '1600 c: a running runner of the new version counts, one of the old version says nothing about it', factOf(c2, 'image').detail);
  const image = h => h.spec.values.template.spec.containers[0];
  for (const [what, edit] of [
    ['its values name another version', (w, h) => { image(h).image = `${RUN}:0.1.3`; }],
    ['its values name no image', (w, h) => { delete image(h).image; }],
    ['the values were not released yet', (w, h) => { h.status.lastAttemptedConfigDigest = `sha256:${'0'.repeat(64)}`; }],
    ['the release does not say which values it holds', (w, h) => { delete h.status.history[0].configDigest; delete h.status.lastAttemptedConfigDigest; }],
    ['its last release is not deployed', (w, h) => { h.status.history[0].status = 'failed'; }],
    ['other values can change the image', (w, h) => { h.spec.valuesFrom = [{ kind: 'Secret', name: 'x' }]; }],
    ['a post-renderer can change the image', (w, h) => { h.spec.postRenderers = [{ kustomize: {} }]; }],
    ['a runner pod of the new version cannot pull', w => { w.pods['arc-runners'].pods.items.push(runner({ waiting: { reason: 'ImagePullBackOff' } })); }],
    ['the pods cannot be read', w => { w.fail = { pods: true }; }],
    ['the HelmRelease makes no runner set', (w, h) => { h.status.inventory.entries = h.status.inventory.entries.filter(e => !/AutoscalingRunnerSet/.test(e.id)); }],
    ['the target also has an ordinary app', (w, h, k) => { k.status.inventory.entries.push({ id: 'media_seerr_apps_Deployment', v: 'v1' }); }],
  ]) {
    const r = await judged(arc(edit));
    ok(['cannot-tell', 'not-yet'].includes(r.verdict) && factOf(r, 'image').result !== 'pass', `1600 c: neither verified nor failed when ${what}`, `${r.verdict} ${factOf(r, 'image').detail}`);
  }
  const gone = world(); for (const p of podsIn(gone, 'media', 'seerr-')) p.spec.containers[0].image = 'ghcr.io/example/unrelated:1';
  hrOf(gone, seerr).spec.values = { ...hrOf(gone, seerr).spec.values, template: { spec: { containers: [{ name: 'app', image: `${repo}:${to}` }] } } };
  const g = (await twice(gone, { prs: [4869] })).b.rec(4869);
  ok(g.verdict === 'cannot-tell' && /no running container, CronJob template or HelmRelease chart/.test(factOf(g, 'image').detail), '1600 c: an ordinary app whose container is missing is not excused by its HelmRelease', `${g.verdict} ${factOf(g, 'image').detail}`);
  const c3 = await judged(arc((w, h) => { image(h).image = `${RUN}:0.1.5`; }, { ...c(7), files: [rfile], patches: { [rfile]: `@@ -1 +1 @@\n-image: ${RUN}:0.1.4\n+image: ${RUN}:0.1.5` } }));
  ok(c3.verdict === 'replaced' && c3.replaced_by?.[0]?.to === '0.1.5', '1600 b and c: a runner image that a later merge replaced closes as replaced', c3.why);
  const sets = (tag, edit = () => {}) => arc((w, h, k) => {
    const b = structuredClone(h); b.metadata.name = 'arc-two'; image(b).image = `${RUN}:${tag}`; w.hr.items.push(b);
    k.status.inventory.entries.push({ id: 'arc-runners_arc-two_helm.toolkit.fluxcd.io_HelmRelease', v: 'v2' }); edit(w);
  }, { ...c(7), files: [rfile2], patches: { [rfile2]: `@@ -1 +1 @@\n-image: ${RUN}:0.1.4\n+image: ${RUN}:0.1.5` } });
  const rfile2 = rfile.replace('/app/', '/two/'), withTwo = w => { const m = w.extraCommits.find(x => x.sha === merge); m.files.push(rfile2); m.patches[rfile2] = m.patches[rfile]; return w; };
  const rview2 = { ...rview, files: [{ path: rfile }, { path: rfile2 }], changedFiles: 2 }, judged2 = async w => factOf((await tick(withTwo(w), { prs: [9400], views: [rview2] })).rec(9400), 'image');
  const s1 = await judged2(sets('0.1.5')), s2 = await judged2(sets('0.1.5', w => w.pods['arc-runners'].pods.items.push(runner({ waiting: { reason: 'ImagePullBackOff' } })))), s3 = await judged2(sets('0.1.9'));
  ok(s1.result === 'pass' && s1.replaced_by?.[0]?.to === '0.1.5' && /HelmRelease arc-runners\/arc-sigo-alumni released/.test(s1.detail), '1600 b and c: one of two runner sets replaced: the other one is still proved', s1.detail);
  ok(s2.result === 'unreadable' && s3.result === 'unreadable', '1600 b and c: the other set with a stuck pod, or a set on a version nobody set, is cannot tell', `${s2.detail} | ${s3.detail}`);

  // d. a replaced merge of the lane itself holds the lane: what releases it, and who is told
  const gate = history => H.pilotHistoryRefusal({ saved: { rv: '1', doc: { meta: { backfill: { compare: { match: true } } }, items: {}, events: [] } }, marker: { backfilled_at: '2026-11-10T00:00:00Z' }, history }, T1 + 3 * DAY, rules);
  const id = b1.events[0].item_id, resolved = (doc, from, end) => ({ ...doc, events: [...doc.events, H.makeEvent({ item_id: id, type: 'resolved', from, to: end, at: iso(T1 + doc.events.length * 60e3), actor: { kind: 'person' }, recorded_by: 'backfill', attempt: 1, reason: 'x', carrier: { repo: REPO, pr: 4869 } })] });
  const seen = doc => { const h = H.replay(doc); return [h.errors.length, !!gate(h), N.heldItems(h).map(x => `${x.pr} ${x.state}`).join()].join(' '); };
  ok(seen(p1.doc) === '0 true 4869 escalated' && seen(resolved(p1.doc, 'escalated', 'done')) === '0 false ', '1600 d: a replaced merge holds the lane until it is resolved to done', `${seen(p1.doc)} | ${seen(resolved(p1.doc, 'escalated', 'done'))}`);
  ok(seen(resolved(p1.doc, 'escalated', 'closed')) === '0 true 4869 closed' && seen(resolved(p1.doc, 'escalated', 'reverted')) === '0 true 4869 reverted' && seen(resolved(resolved(p1.doc, 'escalated', 'reverted'), 'reverted', 'needed')) === '0 true 4869 needed', '1600 d: resolved to closed or reverted, and from there to needed, does not release it, and it is still told', [resolved(p1.doc, 'escalated', 'closed'), resolved(p1.doc, 'escalated', 'reverted'), resolved(resolved(p1.doc, 'escalated', 'reverted'), 'reverted', 'needed')].map(seen).join(' | '));
  // every state the format has: whatever the gate refuses, a person is told, or a later tick settles it
  const anchor = { pr: 1, sha: 'a'.repeat(40), at: iso(T1) }, silent = [], settles = ['failed', 'reverting', 'reverted_unverified', 'merged_unverified', 'awaiting_pin'];
  for (const state of Object.keys(RF.machine.states)) for (const rollback of [undefined, anchor, { ...anchor, recovery: 'verified' }, { ...anchor, recovery: 'failed' }]) for (const kind of ['lane', 'person']) {
    const history = { dups: 0, errors: [], items: new Map([['i', { item: { state, rollback, attempts: [{ actor: { kind } }], carrier: { pr: 1 } } }]]) };
    const refused = !!gate(history), told = N.heldItems(history).length === 1, later_ = settles.includes(state) || (state === 'unknown' && !rollback);
    if (told ? !refused : refused && !later_) silent.push(`${state}/${rollback?.recovery ?? !!rollback}/${kind}`);
  }
  ok(!silent.length, '1600 d: for every state, what holds the lane is told to a person or settled by a later tick', silent.join(', '));
  ok(/S\.composeMorning\(\{[^;]*\bheld: heldItems\(replay\)\.map\(x => \(\{ \.\.\.x, release: R\?\.releaseState\(rel, x\) \}\)\),/.test(readFileSync(join(RES, 'run-night.mjs'), 'utf8')), '1600 d: run-night.mjs hands these to the morning message');
}

// ── 14. story 1605: something shared broke, and an unrelated app was just updated ──────────
// The ticks of the lane, 15 minutes apart, over the samples of two real outages
// (fixtures/gatus-outages.json; the outside apps are the definitions of 2026-12-30). seerr (#4869) is the updated app: on
// 2026-11-09 it has its own real samples, on 2026-12-25 it plays `as`, an app that really failed.
{
  const outages = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/gatus-outages.json'), 'utf8')).outages;
  const night = async ({ day = '2026-12-25', at, n, pr = 4869, own = true, as = null, check = null, gatus = null, edit = () => {}, cfg = {}, minute = i => i * 15, keep = m => m }) => {
    const { first, failed } = outages[day], t0 = Date.parse(first), start = Date.parse(`${day}T${at}Z`), shift = T1 - start, hhmm = t => iso(t).slice(11, 16);
    const asId = fg.definitions.find(d => as && d.names.includes(as.split('_')[1]))?.ks, out = { path: [], events: [], lines: [] };
    let prev = null, doc = null;
    for (let i = 0; i < n; i++) {
      const w = world(), now = T1 + minute(i) * 60e3, when = hhmm(now - shift);
      w.ks.items.push(...checked(checkedIds.filter(id => id !== asId && !ksOf(w, id))));
      w.gatusAt = (to, seconds) => { // on the real minutes; seerr plays `as`, which then has no series of its own
        const all = minutes(to, seconds, t0 + shift, (key, name, t) => {
          const at = hhmm(t - shift), says = (name === 'seerr' ? check?.(at) : null) ?? gatus?.(key, at, t) ?? failed[name === 'seerr' && as ? as : key]?.[(t - t0 - shift) / 60e3] !== '0';
          return says === 'none' ? null : says ? '1' : '0';
        });
        all.data.result = all.data.result.filter(r => r.metric.key !== as);
        return all;
      };
      edit(w, when, now);
      const r = await tick(w, { prs: [pr], own, now, prev, doc, cfg: { write_history_events: true, ...cfg } });
      prev = keep(r.memory, i); doc = r.doc; out.items = JSON.parse(r.memory).items; out.now = now; out.rec = r.rec(pr); out.table = r.table; out.events.push(...r.events.map(e => e.type)); out.lines.push(V.verifyLine(r.summary));
      out.path.push(`${when} ${out.rec.verdict}`);
      (out.recs ||= {})[when] = out.rec;
      if (out.rec.final) break;
    }
    return out;
  };
  const CRASH = (from, to) => (w, when) => { if (when < from || when > to) return; const p = podsIn(w, 'media', 'seerr-')[0], c = p.status.containerStatuses[0]; c.ready = false; c.state = { waiting: { reason: 'CrashLoopBackOff' } }; c.restartCount = 4; p.status.conditions = [{ type: 'Ready', status: 'False' }]; };
  const said = r => `${r.path.join(', ')} | ${r.rec.why}`;
  const holds = (r, name, held) => { ok(!r.events.includes('verification-failed') && r.rec.verdict === 'verified' && r.events.join() === 'verified', `1605 ${name}: no revert is owed, and after the outage it is judged normally: verified`, said(r));
    ok(held.every(t => r.recs[t]?.verdict === 'not-yet' && r.recs[t].facts.some(f => f.held && /^not charged: \d+ apps outside this update failed together at /.test(f.detail)) && !r.recs[t].needs_person), `1605 ${name}: held at ${held.join(', ')}, naming the apps that failed with it`, said(r)); };
  const blames = (r, name, when, cls) => ok(r.rec.verdict === 'failed' && r.rec.attribution === 'own-regression' && r.rec.failing[0].class === cls && r.path.at(-1) === `${when} failed` && r.events.join() === 'verification-failed', `1605 ${name}: failed at ${when} (${cls}), a revert is owed`, said(r));

  // a. the unrelated app, updated shortly before the outage
  const check25 = { at: '14:17:55', n: 7, as: 'internal_headlamp' }, crash25 = { at: '14:17:55', n: 7, as: 'internal_outline', edit: CRASH('14:29', '14:39') }, seerr9 = { day: '2026-11-09', at: '10:15:30', n: 10 };
  holds(await night(check25), 'a, 2026-12-25, its check failed on two reads', ['14:47']);
  const crashed = await night(crash25);
  holds(crashed, 'a, 2026-12-25, its pods crash looped on one read', ['14:32']);
  ok(/; not charged, something shared may be down: #4869/.test(crashed.lines[1]) && !/not charged/.test(crashed.lines.at(-1)), '1605 a: the line of the tick says that it holds, and stops saying so', crashed.lines.join('\n'));
  holds(await night(seerr9), 'a, 2026-11-09, 77 minutes in the night (seerr itself)', ['10:45', '11:00', '11:15', '11:30']);
  const four = await night({ ...seerr9, cfg: { shared_outage: { ...rules.night.verify.shared_outage, min_apps: 4 } } });
  ok(four.rec.verdict === 'failed', '1605 a: with min_apps 4 the same night is charged to seerr: only three others failed', said(four));
  holds(await night({ ...crash25, edit: (w, when) => { if (when >= '14:32') podsIn(w, 'media', 'seerr-')[0].status.containerStatuses[0].restartCount += 1; } }), 'a, 2026-12-25, one restart in the soak', ['14:32']);

  // b. a real regression in a quiet time, and beside one app that is down for its own reason (comfyui, until 14:32)
  const from = t => when => (when >= t ? false : null);
  blames(await night({ at: '13:32:55', n: 7, check: from('13:40') }), 'b, a real regression while one other app is down', '14:02', 'not-ready');
  blames(await night({ at: '13:32:55', n: 7, edit: CRASH('13:40', '23:59') }), 'b, a crash loop while one other app is down', '14:02', 'crash-loop');
  blames(await night({ day: '2026-11-09', at: '12:15:30', n: 4, check: from('12:20') }), 'b, a real regression while nothing else is down', '12:45', 'not-ready');
  // three apps down one after the other, or two with Home Assistant's second check, are no shared outage
  const turns = { comfyui: ['12:21', '12:23'], studio: ['12:25', '12:27'], outline: ['12:29', '12:31'] }, ha = ['comfyui', 'home-assistant', 'panel-gateway-upstream'];
  blames(await night({ day: '2026-11-09', at: '12:15:30', n: 4, check: from('12:20'), gatus: (key, when) => { const t = turns[key.split('_')[1]]; return t && when >= t[0] && when <= t[1] ? false : null; } }), 'b, a real regression while three others fail one after the other', '12:45', 'not-ready');
  blames(await night({ day: '2026-11-09', at: '12:15:30', n: 4, check: from('12:20'), gatus: (key, when) => (ha.includes(key.split('_')[1]) && when >= '12:20' ? false : null) }), 'b, a real regression while two others are down, one of them asked by two checks', '12:45', 'not-ready');

  // c. a real regression that outlives the outage
  blames(await night({ ...check25, n: 9, check: from('14:28') }), 'c, its check still fails after the outage', '15:32', 'not-ready');
  blames(await night({ ...crash25, n: 9, edit: CRASH('14:29', '23:59') }), 'c, its pods still crash loop after the outage', '15:32', 'crash-loop');

  // M2. the first minute of the outage: the first sample with three apps down is of 14:27:51, the tick is of 14:27:45
  const SICK = (from, to) => (w, when) => { if (when < from || when > to) return; const p = podsIn(w, 'media', 'seerr-')[0]; p.status.containerStatuses[0].ready = false; p.status.conditions = [{ type: 'Ready', status: 'False' }]; };
  const early = { at: '14:12:45', n: 9, as: 'internal_outline' }, first = r => r.recs['14:27'].facts.find(f => f.result === 'waiting' && /\(fails if it still holds 600 s after that\)$/.test(f.detail))?.fact;
  for (const [what, edit, name] of [['a pod not Ready', SICK('14:27', '14:43'), 'stable'], ['a crash loop', CRASH('14:27', '14:43'), 'pods'], ['a restart', (w, when) => { if (when >= '14:27') podsIn(w, 'media', 'seerr-')[0].status.containerStatuses[0].restartCount += 1; }, 'stable']]) {
    const r = await night({ ...early, edit });
    holds(r, `M2, ${what} one moment before the others fail`, ['14:42']); ok(first(r) === name && r.recs['14:27'].verdict === 'not-yet', `1605 M2, ${what}: the first read (${name}) is not yet`, said(r));
  }
  const warned = await night({ ...early, edit: (w, when) => { if (when >= '14:27') w.alerts.data.alerts.push({ labels: { severity: 'critical', alertname: 'SeerrDown', namespace: 'media', pod: podsIn(w, 'media', 'seerr-')[0].metadata.name }, state: 'firing', activeAt: iso(T1 + 14 * 60e3) }); } });
  ok(first(warned) === 'alerts' && warned.recs['14:42'].facts.some(f => f.held === 'critical-alert') && warned.rec.verdict === 'not-yet', '1605 M2: a critical alert of 14:26:45 is held too: the others failed within the 5 minutes after it', said(warned));
  const noon = { day: '2026-11-09', at: '12:15:30' };
  const blip = await night({ ...noon, n: 5, edit: SICK('12:30', '12:30') });
  ok(blip.rec.verdict === 'verified' && !blip.events.includes('verification-failed'), '1605 M2: one read of a pod that is not Ready, and Ready on the next, is not charged', said(blip));
  // a container that crashes over and over is read as a crash loop on one tick and as restarted on the next
  for (const [crashAt, cls] of [[0, 'restart-growth'], [15, 'crash-loop']]) blames(await night({ ...noon, n: 8, edit: (w, when) => { if (when < '12:30') return; if (Number(when.slice(3)) % 30 === crashAt) CRASH('00:00', '23:59')(w, when); else podsIn(w, 'media', 'seerr-')[0].status.containerStatuses[0].restartCount = 5; } }),
    `M2, a container that crashes over and over, read as a crash loop only at :${crashAt || '00'} and :${crashAt + 30}`, '12:45', cls);
  // a hold keeps the pods that were Ready before it: one that never gets Ready again is still charged
  const down16 = (key, when) => (['comfyui', 'studio', 'outline', 'grafana'].includes(key.split('_')[1]) && when >= '12:28' && when <= '12:44' ? false : null), hit = { ...noon, n: 9, gatus: down16 };
  const restarts = n => w => { podsIn(w, 'media', 'seerr-')[0].status.containerStatuses[0].restartCount = n; };
  blames(await night({ ...hit, check: when => (when >= '12:29' ? false : null), edit: SICK('12:29', '23:59') }), 'hold A, a pod that is not Ready since the outage, for good', '13:30', 'not-ready');
  blames(await night({ ...noon, n: 9, edit: (w, when) => { SICK('12:29', '23:59')(w, when); w.gatusUnreadable = when === '12:45'; } }), 'hold B, a pod not Ready for good, and one tick without an answer from Prometheus', '13:00', 'not-ready');
  blames(await night({ ...hit, edit: (w, when) => { SICK('12:45', '23:59')(w, when); CRASH('12:29', '12:44')(w, when); } }), 'hold C, a crash loop in the outage, then not Ready for good', '13:30', 'not-ready');
  // but nothing that happened during the hold: a restart that only a much later tick sees, a pod replaced; and the soak starts again
  const later8 = await night({ ...hit, minute: i => (i < 2 ? i * 15 : 480 + i * 15), edit: (w, when) => { SICK('12:29', '12:40')(w, when); if (when > '12:40') restarts(3)(w); } });
  ok(later8.path.join() === '12:15 cannot-tell,12:30 not-yet,20:45 cannot-tell,21:00 verified', '1605 hold D: a restart in the outage, after the last tick that saw it, is not charged hours later', said(later8));
  const swapped = await night({ ...hit, edit: (w, when) => { SICK('12:29', '13:15')(w, when); if (when > '13:15') podsIn(w, 'media', 'seerr-')[0].metadata.uid = 'new'; } });
  ok(swapped.rec.verdict === 'verified' && swapped.recs['13:30'].mem.stable.moves['Deployment/media/seerr'] === 1 && !Object.keys(swapped.rec.mem.stable.replaced).length, '1605 hold E: a pod that was held and then replaced is no churn', said(swapped));
  const soaked = await night({ ...hit, edit: SICK('12:29', '12:45') });
  ok(soaked.path.join() === '12:15 cannot-tell,12:30 not-yet,12:45 not-yet,13:00 cannot-tell,13:15 verified' && factOf(soaked.recs['13:00'], 'stable').result === 'waiting', '1605 hold F: Ready again, the pods are recorded and read once more before it is verified', said(soaked));
  const crashing = world(); CRASH('00:00', '23:59')(crashing, '12:00');
  const o2 = { prs: [4869], own: true, cfg: { write_history_events: true } }, n1 = await tick(crashing, o2), n2 = await tick(crashing, { ...o2, now: T1 + 20 * 3600e3, prev: n1.memory, doc: n1.doc }), n3 = await tick(crashing, { ...o2, now: T1 + 20 * 3600e3 + 900e3, prev: n2.memory, doc: n1.doc });
  ok([n1, n2, n3].map(r => r.rec(4869).verdict).join() === 'not-yet,not-yet,failed', '1605 M2: reads of two nights do not count together, two of one night do', [n1, n2, n3].map(r => r.rec(4869).verdict).join());

  // h. an app that was broken long before the merge says nothing about it. merge: the first check of it is hours later
  const merge = Date.parse(views([4869])[0].mergedAt), OTHERS = ['comfyui', 'studio', 'outline', 'grafana'], nameOf = key => key.split('_')[1];
  const red = (names, from = -Infinity) => (key, when, t) => (names.includes(nameOf(key)) && t >= from ? false : null), and = (...l) => (...a) => (l.some(f => f(...a) === false) ? false : null), at12 = (names, from, to) => (key, when, t) => (names.includes(nameOf(key)) && t >= T1 && when >= from && when <= to ? false : null);
  const long3 = OTHERS.slice(0, 3), real3 = ['grafana', 'sigoalumni', 'slskd'], good = { ...noon, n: 9, edit: CRASH('12:29', '23:59') };
  blames(await night({ ...good, gatus: red(long3) }), 'h a, three apps broken for days and a crash loop of its own', '12:45', 'crash-loop');
  const b3 = await night({ ...noon, n: 9, edit: CRASH('12:29', '12:46'), gatus: and(red(long3), at12(real3, '12:28', '12:44')) });
  holds(b3, 'h b, three apps broken for days and a real outage of three others', ['12:45']);
  blames(await night({ ...good, gatus: and(red(long3), at12(real3, '12:28', '12:44')) }), 'h b, the same, and the crash loop outlives the outage', '13:30', 'crash-loop');
  ok(b3.recs['12:45']?.others_down === 3 && long3.every(n => !b3.recs['12:45'].why.includes(n)), '1605 h b: only the three that worked before are named', said(b3));
  const c79 = await night({ day: '2026-11-09', at: '10:15:30', n: 12, edit: CRASH('10:29', '23:59') });
  blames(c79, 'h c, 2026-11-09, 79 minutes, a crash loop that outlives it', '12:30', 'crash-loop');
  ok(['11:15', '11:30', '12:15'].every(t => c79.recs[t]?.verdict === 'not-yet' && c79.recs[t].others_down === 3), '1605 h c: still held 60 minutes into the outage, and until 45 minutes after its end', said(c79));
  blames(await night({ ...good, gatus: and(red(long3.slice(1)), at12(['grafana'], '12:31', '12:31')) }), 'h d, two apps broken for days and one that fails for a minute', '12:45', 'crash-loop');
  const e24 = await night({ ...good, n: 4, gatus: at12(OTHERS, '12:28', '12:44'), edit: (w, when) => { good.edit(w, when); w.greenUnreadable = true; } });
  ok(e24.rec.verdict === 'cannot-tell' && !e24.events.length && /not charged: cannot tell whether something shared broke \(4 other apps failed together at [^,]+, but whether they had passed since 24 h before the merge could not be read\)/.test(factOf(e24.recs['12:45'] ?? e24.rec, 'pods').detail), '1605 h e: whether they worked before is unreadable: not charged, and said', said(e24));
  const gone = await night({ ...good, n: 4, gatus: at12(long3, '12:28', '12:44'), edit: (w, when) => { good.edit(w, when); w.greenLacks = key => long3.includes(nameOf(key)); } });
  ok(gone.rec.verdict === 'cannot-tell' && !gone.events.length && /3 other apps failed together at [^,]+, but whether they had passed since 24 h before the merge could not be read/.test(factOf(gone.recs['12:45'] ?? gone.rec, 'pods').detail), '1605 h e: a good answer that lacks the three failing checks does not say that they were broken before: not charged', said(gone));
  // the 24 hours are those before the merge: exactly there it starts to count
  const edge = async h => (await night({ ...good, n: 3, gatus: red(long3, merge - h * 3600e3) })).rec.verdict;
  ok(await edge(24.1) === 'failed' && await edge(23.9) === 'not-yet', '1605 h: an app that broke more than 24 hours before the merge does not count, one that broke later does');
  // f. Traefik breaks every app and nobody repairs it: a day later no app was green for 24 hours, and it is still not verified
  const dnsOnly = fg.definitions.filter(d => d.dns).flatMap(d => d.names), day2 = await night({ ...noon, pr: 4873, n: 4, minute: i => (i < 2 ? i * 15 : 26 * 60 + i * 15), gatus: (key, when, t) => (t >= T1 + 5 * 60e3 && !dnsOnly.includes(nameOf(key)) ? false : null) });
  ok(day2.path.length === 4 && day2.rec.verdict === 'cannot-tell' && day2.rec.others_down > 40 && !day2.events.length, '1605 h f: what the update itself broke still counts when it has been broken for more than a day', said(day2));
  // asked only when enough apps are down, once for each moment
  const calls = world(), calls2 = world(); for (const w of [calls, calls2]) { w.ks.items.push(...checked(checkedIds.filter(id => !ksOf(w, id)))); w.greenRequests = []; CRASH('00:00', '23:59')(w, '12:00'); }
  calls.gatusAt = (to, s) => minutes(to, s, 0, (key, name, t) => (OTHERS.slice(0, 2).includes(name) ? '0' : '1')); calls2.gatusAt = (to, s) => minutes(to, s, 0, (key, name, t) => (OTHERS.includes(name) && t >= T1 - 600e3 ? '0' : '1'));
  await tick(calls2, { prs: [4869, 4870], own: true }); await tick(calls, { prs: [4869], own: true });
  ok(calls.greenRequests.length === 0 && calls2.greenRequests.length >= 1 && new Set(calls2.greenRequests).size === calls2.greenRequests.length, '1605 h: the second question is asked only when enough apps are down, and once for each moment', JSON.stringify(calls2.greenRequests));
  const vec = l => ({ status: 'success', data: { resultType: 'vector', result: l.map(([key, v]) => ({ metric: { key }, value: [1, v] })) } });
  ok([...V.gatusGreen?.(vec([['a', '0'], ['a', '1'], ['b', '0']])) ?? []].join() === 'a' && [null, { status: 'error' }, vec([]), vec([['a', 'NaN']]), { status: 'success', data: { resultType: 'matrix', result: [] } }].every(x => V.gatusGreen?.(x) === null), '1605 h: a series that an old Gatus pod left behind does not make a check red, and an odd or empty answer is unreadable');

  // d. app-template reaches 47 of the 57 apps with a check: enough others are left on 2026-12-25, not on 2026-11-09
  const wide = [...new Set(fg.definitions.filter(d => d.app_template).map(d => d.ks))], items = checked(checkedIds);
  const others = async (own, day, t) => { const at = Date.parse(`${day}T${t}Z`), { first, failed } = outages[day], t0 = Date.parse(first);
    const gatus = async (to, s, green) => (green ? greenOf : x => x)(minutes(to, s, t0, (key, name, t) => failed[key]?.[(t - t0) / 60e3] ?? '1'));
    return V.outsideDown?.({ own }, { ks: { items }, now: at, cfg: V.verifyConfig(rules), gatus }, at, at - 3600e3); };
  const t25 = await others(wide, '2026-12-25', '14:32:55'), t9 = await others(wide, '2026-11-09', '11:15:30');
  ok(t25?.apps?.join() === 'ai/studio,frontend/headlamp,network/authentik,observability/grafana' && t9 === null, '1605 d: an app-template update sees four outside apps down on 2026-12-25, and fewer than three on 2026-11-09 (a limit)', JSON.stringify([t25, t9]));

  // e. an update of a shared part that really breaks everything, or only the outside addresses
  const dns = fg.definitions.filter(d => d.dns).flatMap(d => d.names); // these only ask DNS, so they pass while Traefik is broken
  const allFrom = t => (key, when) => (when < t || dns.includes(key.split('_')[1]) ? null : false), extFrom = t => (key, when) => (key.startsWith('external_') && when >= t ? false : null);
  const quiet = { day: '2026-11-09', at: '12:00:30', n: 3 }; // after that outage every check passed
  const asks = (r, name) => ok(r.path.length === 3 && r.rec.verdict === 'cannot-tell' && r.rec.needs_person && !r.rec.gave_up && !r.events.length && /apps outside this update failed together/.test(r.rec.why) && /; NEEDS A PERSON #/.test(r.lines.at(-1)), `1605 e: ${name}: not verified, no revert by itself, a person is asked, without waiting for a second night`, said(r));
  const late = { ...quiet, at: '12:15:30' };
  asks(await night({ ...late, pr: 4873, gatus: allFrom('12:20') }), 'Traefik breaks every app, its own facts pass');
  asks(await night({ ...late, pr: 4874, gatus: extFrom('12:20') }), 'cloudflared breaks only the outside addresses');
  const TRAEFIK = (w, when) => { if (when < '12:20') return; for (const p of podsIn(w, 'network', 'traefik-external-')) { p.status.containerStatuses[0].ready = false; p.status.containerStatuses[0].state = { waiting: { reason: 'CrashLoopBackOff' } }; } };
  asks(await night({ ...late, pr: 4873, gatus: allFrom('12:20'), edit: TRAEFIK }), 'Traefik crash loops and every app fails');
  blames(await night({ ...late, pr: 4873, edit: TRAEFIK }), 'e, Traefik crash loops and no other app fails', '12:45', 'crash-loop');
  const calm = await night({ ...late, pr: 4873 });
  ok(calm.rec.verdict === 'verified', '1605 e: a Traefik update in a quiet time is verified', said(calm));

  const healed = await night({ ...late, n: 8, pr: 4873, gatus: (key, when) => (when <= '12:40' ? allFrom('12:20')(key, when) : null) });
  ok(healed.path.join() === '12:15 cannot-tell,12:30 cannot-tell,12:45 cannot-tell,13:00 cannot-tell,13:15 cannot-tell,13:30 verified' && healed.events.join() === 'verified', '1605 e: Traefik is verified once every app has answered for 45 minutes', said(healed));
  const onlyWide = { shared_outage: { ...rules.night.verify.shared_outage, shared_parts: ['kubernetes/main/apps/ai/**'] } }, tunnel = fx.range.commits.find(c => c.pr === 4874), own4874 = tunnel.files;
  tunnel.files = ['kubernetes/main/apps/kube-system/cilium/app/helmrelease.yaml'];
  const wideOnly = await night({ ...late, pr: 4874, gatus: extFrom('12:20'), cfg: onlyWide }); tunnel.files = own4874;
  const ordinary = await night({ ...late, pr: 4874, gatus: extFrom('12:20'), cfg: onlyWide });
  ok(wideOnly.rec.facts.some(f => f.fact === 'outside') && wideOnly.rec.needs_person && !ordinary.rec.facts.some(f => f.fact === 'outside'), '1605 e, L3: a part that only cluster_wide_targets names (the CNI) is a shared part too', `${said(wideOnly)} | ${said(ordinary)}`);
  const practised = await night({ ...late, pr: 4873, own: false, gatus: allFrom('12:20') });
  ok(practised.rec.verdict === 'cannot-tell' && practised.rec.others_down > 40 && !practised.rec.needs_person && !practised.rec.gave_up, '1605 e: in practice nobody is asked before the second night, and the item is not given up', said(practised));

  // the morning message: an update that breaks four apps does not read only as "still being checked"
  const morning = r => S.composeMorning({ now: r.now, mode: 'live', rules, records: [], verify: r.items, doc: { events: [], items: {} }, historyNote: { needs_person: false, line: 'ok' }, claims: [] }).morning.text.split('\n').slice(1).filter(l => l !== 'NIGHT INCOMPLETE').join(' | ');
  const four4 = ['comfyui', 'studio', 'outline', 'grafana'], breaks = await night({ ...late, n: 4, check: from('12:20'), gatus: (key, when) => (four4.includes(key.split('_')[1]) && when >= '12:20' ? false : null) });
  ok(breaks.path.at(-1) === '13:00 not-yet' && morning(breaks) === 'CHECKING: | - #4869 seerr: held: 4 other apps were down too', '1605: the morning message names an update that is held at the end of the night', morning(breaks));
  const asked1 = await night({ ...late, pr: 4873, gatus: allFrom('12:20') });
  ok(/^NEED YOU: \| - #4873 traefik: held: \d\d other apps were down too; open 1 night$/.test(morning(asked1)), '1605: the morning message says why it asks about a shared part', morning(asked1));

  // the review of 12393e66a (OP1604): a practice item given up while it is held names what failed; a record without its pods' rows does not stop the tick
  const heldUp = await night({ ...late, n: 4, own: false, check: from('12:20'), gatus: (key, when) => (four4.includes(key.split('_')[1]) && when >= '12:20' ? false : null), cfg: { needs_person_after_nights: 1, needs_person_min_ticks: 3 } });
  ok(heldUp.rec.gave_up && heldUp.table.includes(': GIVEN UP, NEEDS A PERSON: not-ready; NOT-YET at ') && morning(heldUp) === 'NEED YOU: | - #4869 seerr: not ready; held: 4 other apps were down too; open 1 night; checks abandoned', '1631 c: an item given up while it is held: the table and the message name what failed', `${said(heldUp)}\n${morning(heldUp)}`);
  const bald = (m, i) => { const x = JSON.parse(m); if (!i) for (const r of Object.values(x.items)) r.baseline = { at: r.baseline.at }; return JSON.stringify(x); };
  const rowless = await night({ ...crash25, own: false, keep: bald }).catch(e => ({ path: [String(e)], rec: {} }));
  ok(rowless.recs?.['14:32']?.facts.some(f => f.held === 'crash-loop') && rowless.rec.verdict === 'verified', '1631 a: a held failure and a record without the rows of its pods: the tick goes on, and they are recorded again', said(rowless));

  // f. Prometheus or Gatus down: nobody can tell
  for (const [what, o] of [['Prometheus gives no answer', { edit: (w, when) => { CRASH('12:20', '23:59')(w, when); if (when >= '12:20') w.gatusUnreadable = true; } }], ['Gatus had no samples for ten minutes', { edit: CRASH('12:20', '23:59'), gatus: (k, when) => (when >= '12:20' && when < '12:30' ? 'none' : null) }]]) {
    const r = await night({ ...late, n: 2, ...o });
    ok(r.rec.verdict === 'cannot-tell' && !r.events.length && /^cannot tell: .*not charged: cannot tell whether something shared broke/.test(r.rec.why), `1605 f: ${what}: a crash loop is cannot tell`, said(r));
  }

  // g. what stays when the outage is over is judged by when it arose
  const stalled = at => (w, when, now) => { if (when < '14:32') return; hrOf(w, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'False', reason: 'UpgradeFailed' }, { type: 'Stalled', status: 'True', reason: 'RetriesExceeded', lastTransitionTime: iso(T1 + at * 60e3) }];
    ksOf(w, 'media/seerr').status.conditions = [{ type: 'Ready', status: 'False', reason: 'HealthCheckFailed' }]; };
  const gave = await night({ at: '14:17:55', n: 9, edit: stalled(20) });
  ok(gave.path.length === 9 && gave.rec.verdict === 'not-yet' && gave.rec.needs_person && !gave.events.length, '1605 g: a HelmRelease that gave up in the outage is held after it too, and a person is asked, without waiting for a second night', said(gave));
  blames(await night({ day: '2026-11-09', at: '12:15:30', n: 3, edit: (w, when, now) => { if (when > '12:20') stalled(10)(w, '99:99', now); } }), 'g, a HelmRelease that gave up in a quiet time', '12:45', 'not-ready');
  const alert = (labels, at) => (w, when) => { if (when >= '14:32') w.alerts.data.alerts.push({ labels: { severity: 'critical', ...labels }, state: 'firing', activeAt: iso(T1 + at * 60e3) }); };
  const mine = { alertname: 'SeerrDown', namespace: 'media', pod: fx.pods.media.pods.items[0].metadata.name };
  const old = await night({ at: '14:17:55', n: 7, edit: alert(mine, 15) });
  ok(old.path.length === 7 && old.rec.verdict === 'not-yet' && factOf(old.rec, 'alerts').held === 'critical-alert' && old.recs['14:32'].needs_person && old.rec.needs_person && !old.recs['14:17'].needs_person, '1605 g, L1: a critical alert that began in the outage and still fires is held, and a person is asked the same night', said(old));
  blames(await night({ at: '14:17:55', n: 7, edit: (w, when) => { alert(mine, 15)(w, when); if (when >= '15:47') alert({ ...mine, alertname: 'SeerrBroken' }, 80)(w, when); } }), 'g, a second alert that began after the outage', '15:47', 'critical-alert');
  const chain = await night({ day: '2026-11-09', at: '12:15:30', n: 2, edit: w => w.alerts.data.alerts.push({ labels: { severity: 'critical', alertname: 'FluxReconciliationFailure', customresource_kind: 'Kustomization', exported_namespace: 'rook-ceph', name: 'rook-ceph-cluster' }, state: 'firing', activeAt: iso(T1) }) });
  ok(chain.rec.verdict === 'cannot-tell' && !chain.events.length && /a part the target depends on, so not charged to this update/.test(chain.rec.why), '1605 g: a critical alert of a part the target depends on is cannot tell, also in a quiet time', said(chain));

  // L2: Prometheus gives no answer about the other apps: it is asked once in a tick, not once for each alert
  const slow = world(), asked = []; slow.ks.items.push(...checked(checkedIds.filter(id => !ksOf(slow, id))));
  for (const i of [1, 2, 3, 4]) slow.alerts.data.alerts.push({ labels: { severity: 'critical', alertname: `Seerr${i}`, namespace: 'media', pod: mine.pod }, state: 'firing', activeAt: iso(T1 - i * 3600e3) });
  slow.gatusAt = (to, s) => { if (s > 300) asked.push(s); return s > 300 ? null : minutes(to, s, 0, () => '1'); };
  const s1 = await tick(slow, { prs: [4869], own: true }), once = asked.length, s2 = await tick(slow, { prs: [4869], own: true, now: T2, prev: s1.memory, doc: s1.doc });
  ok(once === 1 && asked.length === 2 && s2.rec(4869).verdict === 'cannot-tell' && factOf(s2.rec(4869), 'alerts').held === 'critical-alert', '1605 L2: after one unreadable answer the tick asks no more about other apps', JSON.stringify(asked));
  // L3: the time of the evidence is for this tick only
  ok(old.recs['14:32'].facts.every(f => !('at' in f)) && gave.rec.facts.every(f => !('at' in f)), '1605 L3: the record does not keep the time of the evidence');

  // the setting is checked strictly
  const so = rules.night.verify.shared_outage;
  for (const bad of [undefined, null, [], 3, {}, { ...so, min_apps: 1 }, { ...so, min_apps: '3' }, { ...so, window_seconds: 60 }, { ...so, green_before_merge_seconds: undefined }, { ...so, green_before_merge_seconds: 3600 }, { ...so, green_before_merge_seconds: '86400' }, { ...so, more: 1 }, { ...so, shared_parts: [] }, { ...so, shared_parts: 'x' }, { ...so, shared_parts: ['**'] }, { ...so, shared_parts: ['kubernetes/main/apps/**'] }, { ...so, shared_parts: ['kubernetes/main/apps/network/traefik'] }]) ok(!V.verifyConfig(vrules({ shared_outage: bad })).ok, `1605: shared_outage ${JSON.stringify(bad)} is refused`);
}

// ── 15. story 1631: healthy updates that no evidence was found for ─────────────────────────
{
  // a. PR 5339: two Dragonfly pods in a StatefulSet that the operator made
  const reverts = r => r.events.some(e => e.type === 'verification-failed');
  const D1 = Date.parse('2026-12-31T06:00:00Z'), Q = 15 * 60e3, M9 = '9a'.repeat(20), file = 'kubernetes/main/apps/database/dragonfly/cluster/cluster.yaml';
  const view = { number: 5339, state: 'MERGED', title: 'fix(container): update image ghcr.io/dragonflydb/dragonfly to v2.2.1', author: { login: 'app/renovate' }, mergedAt: '2026-12-29T13:54:27Z', mergedBy: { login: 'app/haynes-dev-bot' }, mergeCommit: { oid: M9 }, labels: [{ name: 'type/patch' }],
    body: '| Package | Update | Change |\n|---|---|---|\n| [ghcr.io/dragonflydb/dragonfly](https://redirect.github.com/dragonflydb/dragonfly) | patch | `v2.2.0` → `v2.2.1` |\n', files: [{ path: file }], changedFiles: 1 };
  const fly = (edit = () => {}) => {
    const w = later(world(), { sha: M9, at: view.mergedAt, subject: view.title, pr: 5339, author: 'renovate[bot]', files: [file] }), o = structuredClone(fo);
    const revision = w.source.status.artifact.revision, k = o.dragonfly.ks;
    delete k.spec.dependsOn; k.status.lastAppliedRevision = revision; k.status.lastAttemptedRevision = revision; w.ks.items.push(k);
    w.pods.database = { pods: { items: o.dragonfly.pods }, cronjobs: { items: [] }, jobs: { items: [] } };
    for (const kind of Object.keys(w.controllers)) w.controllers[kind].items.push(...o.controllers[kind].items);
    edit({ w, k, pods: o.dragonfly.pods, set: w.controllers.statefulsets.items.find(x => x.metadata.name === 'dragonfly') });
    return w;
  };
  const run = async (w, w2 = w, more = {}) => { const a = await tick(w, { prs: [5339], views: [view], now: D1, ...more }), b = await tick(w2, { prs: [5339], views: [view], now: D1 + Q, prev: a.memory, doc: a.doc, ...more }); return { a, b, one: a.rec(5339), rec: b.rec(5339) }; };
  const good = await run(fly());
  ok(good.one.verdict === 'not-yet' && good.rec.verdict === 'verified' && good.rec.workloads.join() === 'StatefulSet database/dragonfly' && /^2 container\(s\) in database\/dragonfly run ghcr\.io\/dragonflydb\/dragonfly v2\.2\.1$/.test(factOf(good.rec, 'image').detail) && /StatefulSet\/database\/dragonfly: generation 187 observed; 2 updated and Ready/.test(factOf(good.rec, 'rollout').detail),
    '1631 a: #5339, the pods of a StatefulSet the operator made: verified on two reads', `${good.rec.verdict}: ${good.rec.why}`);
  const rows = async more => { const r = await run(fly(), undefined, more), kept = x => JSON.parse(x.memory).items[r.rec.item], [open, end] = [kept(r.a), kept(r.b)]; return { r, open, end }; }, ours = await rows({}), lanes = await rows({ own: true });
  ok(Object.keys(ours.open.baseline.pods).length === 2 && ours.end.final && JSON.stringify(ours.end.baseline) === JSON.stringify({ at: iso(D1) }) && !('last' in ours.end.mem.stable) && ours.end.mem.stable.passed
    && lanes.end.verdict === 'verified' && Object.keys(lanes.end.baseline.pods).length === 2 && Object.keys(lanes.end.mem.stable.last).length === 2, '1631 e: a finished practice record drops the rows of its pods, which only a next read needs; an open one and the lane\'s own keep them', JSON.stringify([ours.end, lanes.end]));
  const image = v => ({ pods }) => { for (const p of pods) { p.spec.containers[0].image = `ghcr.io/dragonflydb/dragonfly:${v}`; p.status.containerStatuses[0].imageID = `ghcr.io/dragonflydb/dragonfly@sha256:${'0'.repeat(64)}`; } };
  const old = await run(fly(image('v2.2.0')), undefined, { own: true, cfg: { write_history_events: true } });
  ok(old.one.verdict === 'not-yet' && old.rec.verdict === 'failed' && old.rec.failing[0].class === 'wrong-image' && old.rec.attribution === 'own-regression' && reverts(old.b), '1631 a: a wrong image in those pods still fails, on the second read: the operator needs its time', `${old.one.why} | ${old.rec.why}`);
  const twoOf = (n, v) => ({ w, pods, set, k }) => { image('v2.2.0')({ pods }); // three more, made for the same owner; the first n already run v
    for (let i = 0; i < 3; i++) { const s = structuredClone(set), p = structuredClone(pods[0]); s.metadata.name = `dragonfly-${i}`; s.spec.replicas = 1; Object.assign(s.status, { replicas: 1, readyReplicas: 1, updatedReplicas: 1, availableReplicas: 1 }); w.controllers.statefulsets.items.push(s);
      p.metadata.name = `dragonfly-${i}-0`; p.metadata.uid = `u-${i}`; p.metadata.ownerReferences[0].name = s.metadata.name; if (i < n) p.spec.containers[0].image = `ghcr.io/dragonflydb/dragonfly:${v}`; pods.push(p); } };
  const moving = await run(fly(twoOf(1, 'v2.2.1')), fly(twoOf(2, 'v2.2.1'))), stuck = await run(fly(twoOf(1, 'v2.2.1')));
  ok(moving.rec.verdict === 'not-yet' && stuck.rec.verdict === 'failed' && /3 of 5 container\(s\) run/.test(factOf(moving.rec, 'image').detail), '1631 a: an operator that moves them one by one is waited for while it makes progress', `${moving.rec.why} | ${stuck.rec.why}`);
  const ordinary = await run(fly(({ w, k, pods, set }) => { image('v2.2.0')({ pods }); k.status.inventory.entries.push({ id: 'database_dragonfly_apps_StatefulSet', v: 'v1' }); set.spec.updateStrategy = { type: 'RollingUpdate' }; set.status.currentRevision = set.status.updateRevision; }));
  ok(ordinary.one.verdict === 'failed', '1631 a: a StatefulSet that Flux applied itself fails at once, as before', ordinary.one.why);

  // whose they are: only an exact owner in the target's own inventory
  const none = /^no running container/;
  const missed = async (name, edit) => { const r = await run(fly(edit)); ok(r.rec.verdict === 'cannot-tell' && none.test(factOf(r.rec, 'image').detail) && !r.rec.workloads.length, `1631 a: not counted: ${name}`, `${r.rec.verdict}: ${r.rec.why} ${r.rec.workloads}`); };
  const ref = change => ({ set }) => { Object.assign(set.metadata.ownerReferences[0], change); };
  await missed('an owner that is not in the inventory', ({ k }) => { k.status.inventory.entries = [{ id: 'database_other_dragonflydb.io_Dragonfly', v: 'v1' }]; });
  await missed('an owner of another name', ref({ name: 'dragonfly2' }));
  await missed('an owner whose name is the beginning of the one in the inventory', ref({ name: 'dragon' }));
  await missed('an owner of another kind', ref({ kind: 'DragonflyBackup' }));
  await missed('an owner of another API group', ref({ apiVersion: 'dragonfly.example.org/v1alpha1' }));
  await missed('an owner of the core group', ref({ apiVersion: 'v1' }));
  await missed('an owner that is not its controller', ref({ controller: false }));
  await missed('no owner', ({ set }) => { delete set.metadata.ownerReferences; });
  await missed('an owner of the same name in another namespace', ({ k }) => { k.status.inventory.entries = [{ id: 'media_dragonfly_dragonflydb.io_Dragonfly', v: 'v1' }]; });
  const twin = v => ({ w, pods, set }) => { const s = structuredClone(set), p = structuredClone(pods[0]); s.metadata.name = 'cache'; s.metadata.ownerReferences[0].name = 'cache'; w.controllers.statefulsets.items.push(s);
    p.metadata.name = 'cache-0'; p.metadata.uid = 'u-cache'; p.metadata.ownerReferences[0].name = 'cache'; p.spec.containers[0].image = `ghcr.io/dragonflydb/dragonfly:${v}`; w.pods.database.pods.items.push(p); };
  const beside = await run(fly(twin('v1.0.0'))), hidden = await run(fly(x => { twin('v2.2.1')(x); image('v2.2.0')({ pods: x.pods.slice(0, 2) }); }));
  ok(beside.rec.verdict === 'verified' && hidden.rec.verdict === 'failed' && /^2 of 2 container/.test(hidden.rec.failing[0].detail), '1631 a: a pod of another owner in the namespace neither fails the update nor proves it', `${beside.rec.why} | ${hidden.rec.why}`);
  const swap = await run(fly(x => { twin('v2.2.1')(x); x.w.controllers.statefulsets.items = x.w.controllers.statefulsets.items.filter(s => s.metadata.name !== 'dragonfly'); }));
  ok(swap.rec.verdict === 'cannot-tell' && none.test(factOf(swap.rec, 'image').detail), '1631 a: ... also when the target has none of its own');

  // the rollout of an operator's OnDelete StatefulSet: its pods prove it, never its currentRevision
  const half = await run(fly(({ set }) => { set.status.updatedReplicas = 1; })), late = await run(fly(({ set }) => { set.status.observedGeneration--; })), mixed = await run(fly(({ pods }) => { pods[1].metadata.labels['controller-revision-hash'] = 'dragonfly-5bb49b578b'; }));
  ok([half, late, mixed].every(r => r.rec.verdict === 'not-yet' && factOf(r.rec, 'rollout').result === 'waiting'), '1631 a: one pod not replaced yet, an unseen change or pods of two templates still wait', [half, late, mixed].map(r => r.rec.why).join(' | '));
  const setOf = (owner, type = 'OnDelete') => { const s = structuredClone(fo.controllers.statefulsets.items.find(x => x.metadata.name === 'dragonfly')); s.spec.updateStrategy.type = type; return M.controllerRollout({ kind: 'StatefulSet', ns: 'database', name: 'dragonfly', ...(owner && { owner }) }, { statefulsets: { items: [s] } }); };
  ok(setOf('Dragonfly dragonfly').result === 'pass' && setOf().result === 'waiting' && /currentRevision does not match updateRevision; OnDelete/.test(setOf().detail), '1631 a: an OnDelete StatefulSet that no operator made still waits for a person');
  ok(setOf('Dragonfly dragonfly', 'RollingUpdate').result === 'waiting' && setOf('Prometheus x', undefined).result === 'pass', '1631 a: an operator\'s StatefulSet with RollingUpdate still needs its currentRevision: there Kubernetes does move it');
  const crash = await run(fly(({ pods }) => { pods[1].status.containerStatuses[0].state = { waiting: { reason: 'CrashLoopBackOff' } }; pods[1].status.conditions[0].status = 'False'; }));
  ok(crash.rec.verdict === 'failed' && crash.rec.failing.some(x => x.class === 'crash-loop'), '1631 a: a crash loop in those pods fails', crash.rec.why);
  // Rook writes its mons again every few minutes (generation 5848 on 2026-12-31), without a new pod: that is no new rollout
  const rewritten = async (applied, newPod = false) => { const read = generation => { const w = world(), inv = ksOf(w, 'media/seerr').status.inventory.entries, s = structuredClone(fo.controllers.statefulsets.items.find(x => x.metadata.name === 'dragonfly')), pods = structuredClone(fo.dragonfly.pods);
      Object.assign(s.metadata, { namespace: 'media', generation }); s.status.observedGeneration = generation; if (applied) { s.spec.updateStrategy.type = 'RollingUpdate'; s.status.currentRevision = s.status.updateRevision; }
      inv.push({ id: applied ? 'media_dragonfly_apps_StatefulSet' : 'media_dragonfly_dragonflydb.io_Dragonfly', v: 'v1' }); w.controllers.statefulsets.items.push(s); if (newPod && generation > 5) pods[0].metadata.uid = 'u-new';
      for (const p of pods) p.metadata.namespace = 'media'; w.pods.media.pods.items.push(...pods); return w; };
    const o = { prs: [4869] }, a = await tick(read(5), o), b = await tick(read(6), { ...o, now: T2, prev: a.memory, doc: a.doc }); return factOf(b.rec(4869), 'app-check').result; };
  ok(await rewritten(false) === 'pass' && await rewritten(false, true) === 'unreadable' && await rewritten(true) === 'unreadable', '1631 a: a new generation of an operator\'s workload does not move the end of the rollout; a new pod does, and so does the generation of one that Flux applied');
  for (const kind of ['deployments', 'statefulsets', 'daemonsets']) { const w = fly(); w.fail = { [kind]: true }; const r = await run(w); ok(r.rec.verdict === 'cannot-tell' && r.rec.facts.some(f => f.fact === 'workloads' && f.detail.includes(kind)), `1631 a: unreadable ${kind} are cannot tell`, r.rec.why); }

  // the real owners in the cluster, each one level up; the Intel one has no namespace
  const invs = Object.entries(fo.inventories), obj = id => { const [namespace, name] = id.split(' ')[1].split('/'); return { metadata: { namespace, name }, status: { inventory: { entries: fo.inventories[id].map(x => ({ id: x })) } } }; };
  const made = id => { const ks = id.startsWith('Kustomization'), o = obj(id), key = `${o.metadata.namespace}/${o.metadata.name}`; return V.workloadsOf(ks ? { own: [key] } : { own: [], own_hr: [key] }, { items: ks ? [o] : [] }, { items: ks ? [] : [o] }, fo.controllers).workloads.map(w => `${w.kind} ${w.name} by ${w.owner} via ${w.via}`); };
  ok(invs.map(([id]) => `${id.split('/').pop()}: ${made(id).map(x => x.split(' via')[0]).join(', ')}`).join('; ') === 'dragonfly-cluster: StatefulSet dragonfly by Dragonfly dragonfly; intel-device-plugin-gpu: DaemonSet intel-gpu-plugin-intel-gpu-plugin by GpuDevicePlugin intel-gpu-plugin; kube-prometheus-stack: StatefulSet alertmanager-kube-prometheus-stack by Alertmanager kube-prometheus-stack, StatefulSet prometheus-kube-prometheus-stack by Prometheus kube-prometheus-stack; ceph-csi-drivers: DaemonSet rook-ceph.rbd.csi.ceph.com-nodeplugin by Driver rook-ceph.rbd.csi.ceph.com; rook-ceph-cluster: Deployment rook-ceph-mds-ceph-filesystem-a by CephFilesystem ceph-filesystem, Deployment rook-ceph-osd-0 by CephCluster rook-ceph, Deployment rook-ceph-rgw-ceph-objectstore-a by CephObjectStore ceph-objectstore'
    && invs.every(([id]) => made(id).every(x => x.endsWith(` via ${id}`))), '1631 a: every operator-made workload of 2026-12-31 counts to the one target that holds its owner', invs.map(([id]) => made(id)).join('\n'));
  ok(V.workloadsOf({ own: ['database/dragonfly-cluster'] }, { items: [obj('Kustomization database/dragonfly-cluster')] }, { items: [] }).workloads.length === 0, '1631 a: without the list of the cluster (the pilot) nothing is added');

  // b. own images: the pin comes from the history of the pins files
  const img = rules.own_images.find(o => o.id === 'audio-authoring'), [pinA, pinB] = img.pins, S0 = 'a1'.repeat(20), P0 = 'b2'.repeat(20), dig = x => x.repeat(64);
  const src = { number: 9101, state: 'MERGED', title: 'feat(deps): update the toolchain', author: { login: 'app/renovate' }, mergedAt: '2026-11-13T05:00:00Z', mergedBy: { login: 'app/renovate' }, mergeCommit: { oid: S0 }, labels: [{ name: 'type/patch' }], body: '| Package | Update | Change |\n|---|---|---|\n| python | patch | `3.14.0` → `3.14.1` |\n', files: [{ path: 'scripts/audio-authoring/Dockerfile' }], changedFiles: 1 };
  const patch = (x, y, repo = img.image) => `@@ -20,5 +20,5 @@\n             image:\n               repository: ${repo}\n-              tag: 0.2.0@sha256:${dig(x)}\n+              tag: 0.2.0@sha256:${dig(y)}`;
  const made0 = x => `@@ -0,0 +1,3 @@\n+             image:\n+               repository: ${img.image}\n+              tag: 0.2.0@sha256:${dig(x)}`.replace('+              tag', '+               tag'), inBoth = p => ({ [pinA]: p, [pinB]: p });
  const at = m => iso(Date.parse('2026-11-13T05:00:00Z') + m * 60e3), docs = (n, from) => Array.from({ length: n }, (_, i) => ({ sha: (i + 16 + from).toString(16).padStart(2, '0').repeat(20), at: at(from + i / 10), subject: 'docs: a push', pr: 9300 + i, author: 'x', files: ['docs/x.md'] }));
  const cm = (sha_, m, pr, patches, author = 'haynes-dev-bot[bot]') => ({ sha: sha_, at: at(m), subject: 'chore: a pin', pr, author, files: Object.keys(patches), patches });
  // the world of a pin made by hand: PR 9102, 20 minutes after the merge; the build ended after 6
  const hand = ({ pin = cm(P0, 20, 9102, inBoth(patch('a', 'd'))), head = at(12), first = [cm('ab'.repeat(20), -60000, 8001, inBoth(made0('a')))], before = [], after = [], runs = 'd', edit = () => {} } = {}) => {
    const w = world(), revision = `main@sha1:${(after.at(-1) ?? pin ?? { sha: S0 }).sha}`;
    w.oldCommits = [...first, ...before];
    w.extraCommits = [{ sha: S0, at: src.mergedAt, subject: src.title, pr: 9101, author: 'renovate[bot]', files: ['scripts/audio-authoring/Dockerfile'] }, ...docs(3, 15), ...(pin ? [pin] : []), ...after];
    w.source.status.artifact.revision = revision; for (const k of w.ks.items) { k.status.lastAppliedRevision = revision; k.status.lastAttemptedRevision = revision; }
    const flux = { 'kustomize.toolkit.fluxcd.io/namespace': 'flux-system' }, image = `${img.image}:0.2.0@sha256:${dig(runs)}`, c = structuredClone(controllers755.Deployment);
    w.ks.items.push({ metadata: { name: 'audio-authoring', namespace: 'dev', generation: 1, labels: { 'kustomize.toolkit.fluxcd.io/name': 'cluster-apps', ...flux } }, spec: { path: './kubernetes/main/apps/dev/audio-authoring/app', sourceRef: { kind: 'GitRepository', name: 'haynes-ops', namespace: 'flux-system' } },
      status: { observedGeneration: 1, lastAppliedRevision: revision, lastAttemptedRevision: revision, conditions: [{ type: 'Ready', status: 'True', reason: 'ReconciliationSucceeded' }], inventory: { entries: [{ id: 'dev_audio-authoring_apps_Deployment', v: 'v1' }] } } });
    w.pods.dev = { pods: { items: [{ metadata: { name: 'audio-authoring-7f9c8d6b5-x1', namespace: 'dev', uid: 'u1', creationTimestamp: at(23), labels: { 'pod-template-hash': '7f9c8d6b5' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'audio-authoring-7f9c8d6b5' }] }, spec: { nodeName: 'talosw01', containers: [{ name: 'app', image }] },
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'app', imageID: image, ready: true, restartCount: 0, state: { running: {} } }] } }] }, cronjobs: { items: [] }, jobs: { items: [] } };
    c.metadata.namespace = 'dev'; c.metadata.name = 'audio-authoring'; c.spec.replicas = 1; Object.assign(c.status, { replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 }); w.controllers.deployments.items.push(c);
    w.runs = { [S0]: [{ path: img.build, status: 'completed', conclusion: 'success', created_at: at(0.2), run_started_at: at(0.2), updated_at: at(6) }] }; w.prHead = { 9102: head };
    edit(w); return w;
  };
  const go = async (w, more = {}) => { const o = { prs: [9101], views: [src], ...more }, a = await tick(w, o), b = await tick(w, { ...o, now: T2, prev: a.memory, doc: a.doc }); return { a, b, rec: b.rec(9101), pin: factOf(b.rec(9101), 'pin') }; };
  const busy = { cfg: { max_range_commits: 2 } }; // more commits since the merge than one read may attribute
  const h1 = await go(hand(), busy);
  ok(h1.rec.verdict === 'verified' && h1.b.summary.range?.base === undefined && h1.rec.pin.pr === 9102 && h1.pin.detail === `pinned by #9102 (b2b2b2b2 at ${at(20)}), made by hand after this build ended at ${at(6)}`, '1631 b: #5325: a pin made by hand, on a day with more commits than the range limit: verified', `${h1.rec.verdict}: ${h1.rec.why}`);
  const renovate = { ...src, number: 9102, title: 'chore(container): update audio-authoring docker digest', mergedAt: at(20), mergeCommit: { oid: P0 }, labels: [{ name: 'type/digest' }], body: `| Package | Update | Change |\n|---|---|---|\n| ${img.image} | digest | \`aaaaaaa\` → \`ddddddd\` |\n`, files: [{ path: pinA }] };
  const h2 = await go(hand({ head: at(3) }), { ...busy, prs: [9101, 9102], onlyPrs: [9101], views: [src, renovate] });
  ok(h2.rec.verdict === 'verified' && /made after this build started/.test(h2.pin.detail), '1631 b: a pin of Renovate on such a day: verified, by the rule of before', `${h2.rec.verdict}: ${h2.rec.why}`);
  const noFiles = hand({ head: at(3) }); noFiles.fail = { commit: P0 };
  const h3 = await go(noFiles, { ...busy, prs: [9101, 9102], onlyPrs: [9101], views: [src, renovate] });
  ok(h3.rec.verdict === 'cannot-tell' && h3.pin.detail === 'the files of b2b2b2b2, the pin', '1631 b: a pin of Renovate whose files cannot be read is cannot tell', h3.rec.why);
  const wrong = await go(hand({ runs: 'a' }), { ...busy, own: true, cfg: { ...busy.cfg, write_history_events: true } });
  ok(wrong.rec.verdict === 'failed' && wrong.rec.attribution === 'cannot-tell-which-change' && !reverts(wrong.b) && /more than one read can attribute/.test(wrong.rec.why), '1631 b: when it fails, the commits that were not read still forbid to charge it', wrong.rec.why);
  const waits = async (name, o, says, verdict = 'not-yet', more = {}) => { const r = await go(hand(o), { ...busy, ...more }); ok(r.rec.verdict === verdict && says.test(r.pin.detail) && r.rec.facts.length === 1, `1631 b: not verified: ${name}`, `${r.rec.verdict}: ${r.rec.why}`); return r; };
  await waits('the pin was never merged', { pin: null }, /no pin PR is open$/);
  await waits('an edit of the pins file that sets no image', { pin: cm(P0, 20, 9102, { [pinA]: '@@ -40,3 +40,3 @@\n-  replicas: 0\n+  replicas: 1' }) }, /#9102 \(not an update of audio-authoring\)/);
  await waits('another image in the pins file', { pin: cm(P0, 20, 9102, { [pinA]: patch('a', 'd', 'ghcr.io/thaynes43/blender-authoring') }) }, /#9102 \(not an update of audio-authoring\)/);
  await waits('a pin made by hand while the build ran', { head: at(5) }, /#9102 \(made .*, before this build ended at/);
  await waits('a pin made by hand that sets an older digest again', { before: [cm('ac'.repeat(20), -500, 8002, inBoth(patch('a', 'b'))), cm('ad'.repeat(20), -400, 8003, inBoth(patch('b', 'c')))], pin: cm(P0, 20, 9102, inBoth(patch('c', 'a'))), runs: 'a' }, /#9102 \(sets a digest that was pinned before\)/);
  // the review of ea22d353c: the 10 changes before it set b to 9 and 1 to 3; the first of them took a out
  const turns = ['a', 'b', 'c', '4', '5', '6', '7', '8', '9', '1', '2'], ten = turns.slice(1).map((x, i) => cm((i + 60).toString(16).repeat(20), i - 500, 8010 + i, inBoth(patch(turns[i], x))));
  await waits('a pin made by hand that sets the digest again that the 10th change before it took out', { before: ten, pin: cm(P0, 20, 9102, inBoth(patch('2', 'a'))), runs: 'a' }, /#9102 \(sets a digest that was pinned before\)/);
  ok((await go(hand({ before: ten, pin: cm(P0, 20, 9102, inBoth(patch('2', 'd'))) }), busy)).rec.verdict === 'verified', '1631 b: ... and a new digest after those 10 changes is the pin');
  await waits('the history GitHub gives stops before the file was made: an older digest may be missing in it', { first: [], before: ten.slice(-2), pin: cm(P0, 20, 9102, inBoth(patch('2', 'a'))), runs: 'a' }, /^whether b2b2b2b2 #9102 set an older digest again in /, 'cannot-tell');
  for (const [set, not] of [[pinA, pinB], [pinB, pinA]]) await waits(`a pin made by hand that leaves the old build in ${not.split('/').at(-1)}`, { pin: cm(P0, 20, 9102, { [set]: patch('a', 'd') }) }, new RegExp(`#9102 \\(does not set it in ${not.replaceAll('.', '\\.')}\\)`));
  await waits('two digests in one change', { pin: cm(P0, 20, 9102, { [pinA]: patch('a', 'd'), [pinB]: patch('a', 'e') }) }, /cannot be tied to this build/);
  await waits('a tag without a digest', { pin: cm(P0, 20, 9102, inBoth(patch('a', 'd').replace(/@sha256:\w+$/, ''))) }, /cannot be tied to this build/);
  await waits('a push without a pull request', { pin: cm(P0, 20, null, inBoth(patch('a', 'd'))) }, /cannot be tied to this build/);
  for (const [what, r] of [['failed', { conclusion: 'failure' }], ['still runs', { status: 'in_progress' }], ['is not there', { path: 'another.yml' }]]) await waits(`by hand, and the build ${what}`, { edit: w => Object.assign(w.runs[S0][0], r) }, /cannot be tied to this build/);
  const both = { ...src, files: [...src.files, { path: 'scripts/blender-authoring/Dockerfile' }], changedFiles: 2 };
  const two = await go(hand({ edit: w => { w.extraCommits[0].files.push('scripts/blender-authoring/Dockerfile'); w.oldCommits[0].files.push(...rules.own_images.find(o => o.id === 'blender-authoring').pins); } }), { ...busy, views: [both] });
  ok(two.rec.verdict === 'not-yet' && /cannot be tied to this build/.test(two.pin.detail), '1631 b: not verified: a pin made by hand while two images wait: only the build of one was read', two.rec.why);
  // unreadable is cannot tell, and never "no pin"
  await waits('the history of the pins file cannot be read', { edit: w => { w.fail = { log: true }; } }, /^the history of kubernetes\/main\/apps\/dev\/audio-authoring\/app\/helmrelease\.yaml since the merge$/, 'cannot-tell');
  await waits('the pins file has no history on main', { edit: w => { w.oldCommits = []; w.extraCommits = w.extraCommits.filter(c => c.pr !== 9102); } }, /^the history of/, 'cannot-tell');
  await waits('a commit of the history has no time', { before: [{ ...cm('ae'.repeat(20), -500, 8002, { [pinA]: patch('a', 'b') }), at: undefined }] }, /^the history of/, 'cannot-tell');
  await waits('the history read does not reach back to the merge', { after: Array.from({ length: 30 }, (_, i) => cm((i + 160).toString(16).repeat(20), 30 + i, 9400 + i, { [pinA]: '@@ -40,3 +40,3 @@\n-  a: 0\n+  a: 1' })) }, /^the history of/, 'cannot-tell');
  await waits('what the commit set cannot be read', { pin: { ...cm(P0, 20, 9102, { [pinA]: '' }), patches: {} } }, /^what b2b2b2b2 #9102 set in /, 'cannot-tell');
  await waits('a tag whose image the patch does not show', { pin: cm(P0, 20, 9102, { [pinA]: `@@ -22,1 +22,1 @@\n-              tag: 0.2.0@sha256:${dig('a')}\n+              tag: 0.2.0@sha256:${dig('d')}` }) }, /^what b2b2b2b2 #9102 set in /, 'cannot-tell');
  await waits('an older change of the file cannot be read', { before: [{ ...cm('ac'.repeat(20), -500, 8002, { [pinA]: '' }), patches: {} }] }, /^whether b2b2b2b2 #9102 set an older digest again in /, 'cannot-tell');
  const nothing = (n, from) => Array.from({ length: n }, (_, i) => cm((i + (from < 0 ? 60 : 100)).toString(16).padStart(2, '0').repeat(20), from + i, 9500 + i, { [pinA]: '@@ -40,3 +40,3 @@\n-  a: 0\n+  a: 1' }));
  await waits('fewer than 10 older changes of the file fit in the history read', { before: nothing(12, -500), after: nothing(22, 30) }, /^whether b2b2b2b2 #9102 set an older digest again in /, 'cannot-tell');
  await waits('when the pin was made cannot be read', { head: null }, /^when #9102, an update of audio-authoring, was made/, 'cannot-tell');

  // c. the words: only a missing proof asks nobody
  const C3 = { needs_person_min_ticks: 3 };
  const giveUp = async (ws, o, full = m => m) => { const w = [ws].flat(), p = [await tick(w[0], { ...o, cfg: { ...o.cfg, ...C3 } })]; for (const [i, t] of [Q, DAY].entries()) p.push(await tick(w[i + 1] ?? w.at(-1), { ...o, cfg: { ...o.cfg, ...C3 }, now: (o.now ?? T1) + t, prev: i ? full(p.at(-1).memory) : p.at(-1).memory, doc: p[0].doc })); const r = p.at(-1), rec = r.rec(o.prs[0]);
    const said = S.composeMorning({ now: (o.now ?? T1) + DAY, mode: 'live', rules, records: [], verify: r.records, doc: { events: [], items: {} }, historyNote: { needs_person: false, line: 'ok' }, claims: [] }).morning.text; return { r, rec, said }; };
  const F = { prs: [5339], views: [view], now: D1 }, noOwner = ref({ name: 'other' });
  const quiet = await giveUp(fly(noOwner), F), blind = await giveUp(hand({ edit: w => { w.fail = { log: true }; } }), { prs: [9101], views: [src], cfg: busy.cfg });
  for (const [name, x, n] of [['no container found', quiet, '5339 dragonfly'], ['no pin history', blind, '9101 python']]) ok(x.rec.gave_up && x.rec.final && x.rec.unchecked && x.rec.needs_person === false && /^COULD NOT BE CHECKED: open on 2 of/.test(x.rec.why) && /: GIVEN UP, COULD NOT BE CHECKED: CANNOT-TELL at/.test(x.r.table) && x.r.summary.given_up.length === 1 && !x.r.summary.needs_person.length && !/NEEDS A PERSON/.test(V.verifyLine(x.r.summary))
    && / 0 need you,.*, 1 could not be checked/.test(x.said) && x.said.includes(`\nCOULD NOT BE CHECKED:\n- #${n}: open 2 nights`) && !/NEED YOU:/.test(x.said), `1631 c: ${name}: given up, and nobody is asked`, `${x.rec.why}\n${x.said}`);
  const trouble = [
    ['a pod that crashes beside it', await giveUp(fly(x => { twin('v2.2.1')(x); noOwner(x); const s = x.w.controllers.statefulsets.items.at(-1), p = x.w.pods.database.pods.items.at(-1); s.metadata.ownerReferences = []; x.k.status.inventory.entries.push({ id: 'database_cache_apps_StatefulSet', v: 'v1' }); p.spec.containers[0].image = 'x/y:1'; s.spec.replicas = 1; p.status.containerStatuses[0].state = { waiting: { reason: 'CrashLoopBackOff' } }; }), F)],
    ['a rollout that does not end beside it', await giveUp(fly(x => { twin('v2.2.1')(x); noOwner(x); const s = x.w.controllers.statefulsets.items.at(-1), p = x.w.pods.database.pods.items.at(-1); s.metadata.ownerReferences = []; s.spec.replicas = 2; x.k.status.inventory.entries.push({ id: 'database_cache_apps_StatefulSet', v: 'v1' }); p.spec.containers[0].image = 'x/y:1'; }), F)],
    ['a critical alert beside it', await giveUp((() => { const w = fly(noOwner); w.alerts.data.alerts.push({ labels: { severity: 'critical', alertname: 'X', namespace: 'database' }, state: 'firing', activeAt: iso(D1) }); return w; })(), F)],
    ['a pin that never came', await giveUp(hand({ pin: null }), { prs: [9101], views: [src], cfg: busy.cfg })],
    ['a failed build', await giveUp(hand({ pin: null, edit: w => { w.runs[S0][0].conclusion = 'failure'; } }), { prs: [9101], views: [src], cfg: busy.cfg })],
    ['a version that cannot be read', await giveUp(fly(({ pods }) => { for (const p of pods) { p.spec.containers[0].image = `ghcr.io/dragonflydb/dragonfly@sha256:${'0'.repeat(64)}`; } }), F)],
    ['controllers that cannot be read', await giveUp((() => { const w = fly(); w.fail = { statefulsets: true }; return w; })(), F)],
  ];
  for (const [name, x] of trouble) ok(x.rec.gave_up && !x.rec.unchecked && x.rec.needs_person && /^NEEDS A PERSON: /.test(x.rec.why) && /GIVEN UP, NEEDS A PERSON/.test(x.r.table) && / 1 need you,/.test(x.said) && x.said.includes('open 2 nights; checks abandoned') && !/COULD NOT|could not/.test(x.said), `1631 c: ${name}: a person is still asked`, `${x.rec.why}\n${x.said}`);
  // the review of ea22d353c: what the ticks before knew is not hidden by a read that fails on the last one
  const O = { prs: [9101], views: [src], cfg: busy.cfg }, never = () => hand({ pin: null }), broken = () => hand({ pin: null, edit: w => { w.runs[S0][0].conclusion = 'failure'; } }), dark = more => hand({ pin: null, edit: w => { w.fail = { log: true }; Object.assign(w, more); } });
  for (const [name, ws] of [['a pin that never came', [never(), never(), dark()]], ['a pin that was not there between two reads that failed', [dark(), never(), dark()]], ['a failed build', [broken(), broken(), dark()]], ['a failed build that is still the last one', [broken(), dark({ runs: broken().runs }), dark({ runs: broken().runs })]], ['a failed build, and then no answer about builds either', [broken(), dark({ runs: {} }), dark({ runs: {} })]]]) {
    const x = await giveUp(ws, O);
    ok(x.rec.verdict === 'cannot-tell' && x.rec.gave_up && !x.rec.unchecked && x.rec.needs_person && /^NEEDS A PERSON: /.test(x.rec.why) && / 1 need you,/.test(x.said), `1631 c: ${name}, and at the end no history from GitHub: a person is still asked`, `${x.rec.why}\n${x.said}`);
  }
  const running = hand({ pin: null, edit: w => { w.runs[S0][0].status = 'in_progress'; } }), since = await giveUp([running, dark(), dark()], O);
  ok(since.rec.unchecked && !since.rec.needs_person, '1631 c: a build that still ran, and no history from then on: nothing wrong is known, so nobody is asked', since.rec.why);

  // e. the memory is full: a record goes by when it was finished, and what the next message must name goes last
  const filled = (id, more, bytes = 1500) => [id, { pr: 1, item: id, name: `x/${id}`, practice: true, final: true, verdict: 'verified', merged_at: '2026-12-30T04:00:00Z', verdict_at: iso(D1 - 3600e3), facts: [{ fact: 'image', result: 'pass', detail: 'y'.repeat(bytes) }], ...more }];
  const pack = (...rs) => text => { const m = JSON.parse(text); for (const [id, r] of rs) m.items[id] = r; return JSON.stringify(m); };
  const tight = { ...F, cfg: { max_state_bytes: 9000 } }, before5 = Array.from({ length: 5 }, (_, i) => filled(`old${i}`, {})), crowd = await giveUp(fly(noOwner), tight, pack(...before5));
  ok(crowd.said.includes('\nCOULD NOT BE CHECKED:\n- #5339 dragonfly: open 2 nights') && Buffer.byteLength(crowd.r.memory) <= 9000 && crowd.r.summary.trimmed > 0, '1631 e: a full memory: the update given up this night has the oldest merge, and the message still names it', `${JSON.stringify(crowd.r.summary.trimmed)} ${Object.keys(crowd.r.records)}\n${crowd.said}`);
  const late5 = Array.from({ length: 5 }, (_, i) => filled(`late${i}`, { verdict_at: iso(D1 + DAY + 60e3) })), asked = await giveUp(fly(({ pods }) => { for (const p of pods) p.spec.containers[0].image = `ghcr.io/dragonflydb/dragonfly@sha256:${'0'.repeat(64)}`; }), tight, pack(...late5));
  ok(asked.said.includes('NEED YOU:\n- #5339 dragonfly: open 2 nights; checks abandoned') && asked.r.summary.trimmed > 0, '1631 e: ... also before records that were finished after it and only say verified', asked.said);
  const told = await giveUp(fly(noOwner), tight, pack(...before5.slice(0, 3), filled('told', { verdict: 'cannot-tell', gave_up: true, needs_person: true, verdict_at: iso(D1 - 5 * DAY) })));
  ok(!('told' in told.r.records) && 'old2' in told.r.records, '1631 e: one that an earlier message named goes by its age', String(Object.keys(told.r.records)));
  const wide = await giveUp(fly(noOwner), tight, pack(...['f1', 'f2'].map(id => filled(id, { pr: Number(id[1]), verdict: 'failed', attribution: 'own-regression', failing: [{ fact: 'pods', class: 'crash-loop' }], verdict_at: iso(D1 + DAY - 60e3) }, 6000))));
  ok(/FAILED:\n- #1 f1: .*by update\n- #2 f2: .*by update/.test(wide.said) && wide.said.includes('- #5339 dragonfly: open 2 nights') && wide.r.summary.compacted > 0 && !wide.r.summary.trimmed && Buffer.byteLength(wide.r.memory) <= 9000, '1631 e: records the message names lose their details before one of them goes, and keep their words', `${JSON.stringify(wide.r.summary.compacted)}\n${wide.said}`);
  const undated = await giveUp(fly(noOwner), F, pack(...[undefined, 'soon'].map((verdict_at, i) => filled(`bad${i}`, { needs_person: true, verdict_at })), ...before5)).catch(e => ({ said: String(e) }));
  ok(undated.r && 'bad0' in undated.r.records && undated.said.includes('- #5339 dragonfly: open 2 nights'), '1631 e: a damaged record without a readable finish time does not stop the tick', undated.said);
  const fit = (n, now = D1) => { const m = { items: Object.fromEntries([filled('a', { needs_person: true }), filled('b', { verdict_at: iso(D1) }), filled('c', { verdict_at: iso(D1 - 7200e3) })]), done: {} }; V.fitMemory(m, { max_items_kept: n, max_state_bytes: 9000 }, () => false, () => '', r => !!r.needs_person); return Object.keys(m.items).join(); };
  ok(fit(2) === 'a,b' && fit(1) === 'a', '1631 e: max_items_kept takes them in the same order', `${fit(2)} ${fit(1)}`);

  const crammed = { items: Object.fromEntries([...Array.from({ length: 80 }, (_, i) => filled(`n${String(i).padStart(2, '0')}`, { needs_person: true, unchecked: true, verdict_at: iso(D1 + i * 60e3) }, 400)), filled('open', { final: false, verdict: 'cannot-tell', blind: 3, pin: { state: 'unreadable', build: { state: 'failure' } } })]), done: {} };
  const cf = V.fitMemory(crammed, { max_items_kept: 99, max_state_bytes: 9000 }, id => id === 'open', () => '', r => !!r.needs_person), kept80 = Object.keys(crammed.items);
  ok(Buffer.byteLength(cf.text) <= 9000 && kept80.includes('open') && kept80.includes('n79') && !kept80.includes('n00') && cf.counts.trimmed > 0 && !cf.counts.trimmed_open && crammed.items.n79.compacted && crammed.items.n79.unchecked && crammed.items.open.compacted && crammed.items.open.blind === 3 && crammed.items.open.pin.build.state === 'failure',
    '1631 e: when even the named ones do not fit, the oldest of them goes, never an open one; that one keeps what is known of its pin', `${Buffer.byteLength(cf.text)} ${kept80} ${JSON.stringify(cf.counts)}`);

  // the review of 12393e66a (OP1604)
  // a. the list of finished items is cut first; one whose record is still there is not judged again
  const cut = { ...JSON.parse(quiet.r.memory), since: '2026-11-01T00:00:00.000Z', done: {} };
  for (const [name, m, n] of [['the list of finished items was cut', cut, 0], ['neither the list nor the record is left', { ...cut, items: {} }, 1]]) {
    const next = await tick(fly(noOwner), { ...F, onlyPrs: null, cfg: { ...C3, practice: true }, now: D1 + DAY + Q, prev: JSON.stringify(m), doc: quiet.r.doc });
    ok(next.summary.candidates === n && next.summary.evaluated.length === n && (n || next.rec(5339).verdict_at === quiet.rec.verdict_at && next.rec(5339).item in JSON.parse(next.memory).done), `1631 a: ${name}: ${n} to judge`, JSON.stringify([next.summary.candidates, next.summary.evaluated, next.summary.why_not]));
  }
  // ... but the lane's own merge is, until the history has its verdict: the write may have failed
  const ownAll = { ...F, own: true, onlyPrs: null, cfg: { write_history_events: true } }, own1 = await tick(fly(), ownAll), own2 = await tick(fly(), { ...ownAll, now: D1 + Q, prev: own1.memory, doc: own1.doc }), own3 = await tick(fly(), { ...ownAll, now: D1 + 2 * Q, prev: own2.memory, doc: own1.doc });
  ok(own2.rec(5339).final && [own2, own3].every(r => r.summary.evaluated.join() === '5339' && r.events.map(e => e.type).join() === 'verified'), '1631 a: the lane\'s own merge is judged again while the history has no verdict of it', JSON.stringify([own2.summary.evaluated, own3.summary.evaluated, own3.events.map(e => e.type)]));
  // b. a failed build counts until a later build is pinned: this one carried the change
  const unseen = edit => hand({ head: at(12), edit: w => { w.runs[S0][0].conclusion = 'failure'; w.pods.dev.pods.items[0].spec.containers[0].image = 'x/y:1'; w.pods.dev.pods.items[0].status.containerStatuses[0].imageID = 'x/y:1'; edit?.(w); } });
  const P = { ...O, prs: [9101, 9102], onlyPrs: [9101], views: [src, renovate] }, repaired = await giveUp(unseen(), P), lost = await giveUp([broken(), unseen(), unseen(w => { w.fail = { log: true }; })], P);
  ok(repaired.rec.pin.state === 'merged' && repaired.rec.pin.build.state === 'failure' && repaired.rec.unchecked && !repaired.rec.needs_person && !repaired.rec.known && /, 1 could not be checked/.test(repaired.said) && !/build failed/.test(repaired.said), '1631 b: a failed build, a later one is pinned and healthy, and no container shows the image: nobody is asked', `${repaired.rec.why}\n${repaired.said}`);
  ok(lost.rec.gave_up && lost.rec.needs_person && lost.rec.known === 'build failed', '1631 b: ... but it counts again when the pin cannot be read any more', lost.rec.why);
  // c. what is known to have failed is in the words of an item given up, also when the last reads do not say it
  for (const [name, x] of [['on the last read', trouble.find(t => t[0] === 'a failed build')[1]], ['before the last reads', await giveUp([broken(), broken(), dark({ runs: {} })], O)]]) ok(/: GIVEN UP, NEEDS A PERSON: build failed; (NOT-YET|CANNOT-TELL) at /.test(x.r.table) && x.said.includes('NEED YOU:\n- #9101 python: build failed; open 2 nights; checks abandoned'), `1631 c: a build that failed, seen ${name}: the table and the message name it`, `${x.rec.why}\n${x.said}`);
  ok(trouble.filter(([n]) => n !== 'a failed build').every(([, x]) => !x.rec.known && !/build failed/.test(x.said)), '1631 c: no failure is named where none is known');
  // d. a shortened record still says which merge it is of, and whether that is a revert
  const short2 = { items: Object.fromEntries([filled('r', { recovery: true, merge_commit: S0, known: 'build failed', final: false }, 9000)]), done: {} }; V.fitMemory(short2, { max_items_kept: 9, max_state_bytes: 9000 }, () => true, () => '');
  ok(short2.items.r.compacted && short2.items.r.recovery === true && short2.items.r.merge_commit === S0 && short2.items.r.known === 'build failed', '1631 d: a shortened record keeps recovery, merge_commit and what failed', JSON.stringify(short2.items.r));

  const mine = await giveUp(fly(noOwner), { ...F, own: true });
  ok(!mine.rec.gave_up && !mine.rec.unchecked && mine.rec.needs_person && / 1 need you,/.test(mine.said), '1631 c: the lane\'s own merge always asks', mine.said);
}

// ── 16. the facts behind a release of the lane (OP1604, night-release.mjs releaseFacts) ──────
// The same reads and facts as a verdict, but nothing is excused: not what was broken before the
// merge, not a failure seen once, not an outage of other apps. seerr (#4869) is the held merge.
{
  const D0 = T1 - 3600e3, DECIDED = 'c5'.repeat(20), NAME = 'ghcr.io/seerr-team/seerr', PR = 4869, MERGE = sha(PR), src = views([PR])[0];
  const seerr = w => podsIn(w, 'media', 'seerr-')[0];
  // healthy, Ready for 20 minutes, and Flux has applied the commit with the decision
  const good = (edit = () => {}, more) => { const w = later(world(), { sha: DECIDED, at: iso(D0), subject: 'chore: release', pr: 9100, files: [R.RELEASE_PATH] }, ...(more ? [more] : []));
    for (const p of podsIn(w, 'media', 'seerr-')) for (const c of p.status.conditions) c.lastTransitionTime = iso(T1 - 1200e3);
    edit(w); return w; };
  const ask = async (w, o = {}, t = {}) => { const { decision, merged, digest, ...entry } = { merged: src.mergedAt, merge_commit: MERGE, runs: [{ name: NAME, version: 'v3.5.2' }], ...o };
    return (await tick(w, { prs: [PR], onlyPrs: [], ...t, deps: { release: ctx => R.releaseFacts({ entry, merged, digest, decision: decision ?? { sha: DECIDED, at: iso(D0) } }, ctx) } })).release; };
  const runs = version => w => { const p = seerr(w); p.spec.containers[0].image = `${NAME}:${version}`; for (const c of p.status.containerStatuses) c.image = `${NAME}:${version}`; };
  const all = ['applied', 'helmreleases', 'rollout', 'pods', 'alerts', 'image', 'stable', 'app-check'];

  const fine = await ask(good());
  ok(fine?.ok && fine.why === null && fine.notes.length === 0 && fine.checks.map(c => c.split(':')[0]).join() === all.join() && fine.checks.every(c => /: pass \(/.test(c)), 'OP1604: a healthy app passes every fact', JSON.stringify(fine));
  const back = await ask(good(runs('v3.5.1')), { runs: [{ name: NAME, version: 'v3.5.1' }] }), newer = await ask(good(runs('v3.6.0')), { runs: [{ name: NAME, version: 'v3.6.0' }] });
  ok(back.ok && newer.ok, 'OP1604: also when it runs the old version again, or a later one, and the file says so', JSON.stringify([back.why, newer.why]));

  const older = '2026-10-01T00:00:00Z', alert = o => w => w.alerts.data.alerts.push({ labels: { alertname: 'SeerrDown', severity: 'critical', namespace: 'media', pod: seerr(w).metadata.name, ...o }, state: 'firing', activeAt: '2026-11-05T00:00:00Z' });
  const CRASH = { waiting: { reason: 'CrashLoopBackOff' } }, dep = w => w.controllers.deployments.items.find(o => o.metadata.name === 'seerr');
  for (const [name, edit, re, o, t] of [
    ['the file names a version it does not run', () => {}, /^image: (waiting|fail) /, { runs: [{ name: NAME, version: 'v3.5.1' }] }], ['it runs another one than the file says', runs('v3.5.1'), /^image: /],
    ['Flux has not applied the decision yet', w => { for (const k of w.ks.items) k.status.lastAppliedRevision = `main@sha1:${MERGE}`; }, /^applied: waiting /], ['its Kustomization failed long before the merge', w => { const k = ksOf(w, 'media/seerr'); Object.assign(k.status.conditions.find(c => c.type === 'Ready'), { status: 'False', reason: 'BuildFailed', lastTransitionTime: older }); }, /^applied: /],
    ['the Kustomizations cannot be read', w => { w.fail = { ks: true }; }, /^applied: unreadable /], ['the HelmReleases cannot be read', w => { w.fail = { hr: true }; }, /^applied: unreadable /], ['what the merge changed cannot be read', w => { w.fail = { commit: MERGE }; }, /^applied: unreadable \(the files of a588e236\)$/, { }, { views: [{ ...src, files: undefined }] }],
    ['its HelmRelease failed', w => { Object.assign(hrOf(w, 'media/seerr').status.conditions.find(c => c.type === 'Ready'), { status: 'False', reason: 'UpgradeFailed', lastTransitionTime: older }); }, /^helmreleases: /], ['its rollout is not complete', w => { dep(w).status.updatedReplicas = 0; }, /^rollout: /], ['its controllers cannot be read', w => { w.fail = { deployments: true }; }, /^rollout: unreadable |^workloads: unreadable /],
    ['other controllers cannot be read, so its workloads are not all known', w => { w.fail = { statefulsets: true }; }, /^workloads: unreadable \(.*statefulsets/],
    ['a crash loop, first seen now', w => { const c = seerr(w).status.containerStatuses[0]; c.state = CRASH; c.restartCount = 9; c.ready = false; }, /^(rollout|pods): /], ['its pods cannot be read', w => { w.fail = { pods: true }; }, /: unreadable /],
    ['a critical alert from long before the merge', alert(), /^alerts: fail .*SeerrDown/], ['the alerts cannot be read', w => { w.alertsUnreadable = true; }, /^alerts: unreadable /], ['its check is red', w => { w.gatusFailed = true; }, /^app-check: (waiting|unreadable) .*Gatus internal_seerr failed/], ['its check was red before the decision and is red now', w => { w.gatusFailed = true; w.gatusBeforeFailed = true; }, /^app-check: unreadable .*failed/],
    ['its check cannot be read', w => { w.gatusUnreadable = true; }, /^app-check: unreadable /], ['its check has no fresh sample', w => { w.gatusAgeMs = 1300e3; }, /^app-check: unreadable /], ['its check has no series', w => { w.gatusNames = ['other']; }, /^app-check: unreadable /],
    ['its pod is Ready for 599 seconds', w => { seerr(w).status.conditions[0].lastTransitionTime = iso(T1 - 599e3); }, /^stable: waiting \(its pods are Ready since 2026-11-13T12:50:01\.000Z, 600 s asked for\)$/], ['nobody knows since when its pod is Ready', w => { delete seerr(w).status.conditions[0].lastTransitionTime; }, /^stable: unreadable /]]) {
    const r = await ask(good(edit), o, t);
    ok(r?.ok === false && re.test(r.why), `OP1604: no release while ${name}`, JSON.stringify(r));
  }
  const nowhere = await ask(good(), { merge_commit: sha(4871), runs: [{ name: 'anthropics/claude-code-action', version: 'v1.0.275' }] });
  ok(!nowhere.ok && /^applied: unreadable /.test(nowhere.why), 'OP1604: nor for an update that reaches nothing in the cluster', JSON.stringify(nowhere));
  ok((await ask(good(w => { seerr(w).status.conditions[0].lastTransitionTime = iso(T1 - 600e3); }))).ok, 'OP1604: Ready for exactly 600 seconds is long enough');

  const held = (fact, app_check) => ['pass', 'not-applicable', 'waiting', 'unreadable', 'fail', undefined].map(result => (R.blocks({ fact, result }, { app_check }) ? 1 : 0)).join('');
  ok(['applied', 'image'].every(f => held(f, 'none') === '011111') && ['helmreleases', 'rollout', 'pods', 'alerts', 'stable'].every(f => held(f) === '001111') && held('app-check') === '011111' && held('app-check', 'none') === '001111', 'OP1604: only a pass counts for applied and image; not applicable is enough for the others, for the app check only when the file says so');

  // an app without a check of its own: the file has to say so, and then the event says it too
  const NONE = 'the app has no check of its own, so the lane did not check that it answers';
  for (const [name, edit, cfg] of [['no endpoint at all', w => { for (const o of [ksOf(w, 'media/seerr'), hrOf(w, 'media/seerr')]) if (o.status?.inventory) o.status.inventory.entries = o.status.inventory.entries.filter(e => !/gatus-ep/.test(e.id)); }],
    ['a check that is switched off', w => { w.gatusNames = ['other']; }, { gatus_endpoints: { 'media/seerr-gatus-ep': { names: ['seerr'], off: ['seerr'] } } }]]) {
    const r = await ask(good(edit), {}, { cfg }), said = await ask(good(edit), { app_check: 'none' }, { cfg });
    ok(!r.ok && /^app-check: the app has no check of its own, and the file does not say "app_check": "none" \(/.test(r.why), `OP1604: ${name}: no release unless the file says it`, JSON.stringify(r));
    ok(said.ok && said.notes.join() === NONE && said.checks.some(c => /^app-check: not-applicable \(/.test(c)), `OP1604: ${name}: with it the release says what was not checked`, JSON.stringify(said));
  }
  for (const [name, edit] of [['red', w => { w.gatusFailed = true; }], ['unreadable', w => { w.gatusUnreadable = true; }]]) ok(!(await ask(good(edit), { app_check: 'none' })).ok, `OP1604: "app_check": "none" does not excuse a check that is ${name}`);
  const mixed = await ask(good(), {}, { cfg: { gatus_endpoints: { 'media/seerr-gatus-ep': { names: ['seerr', 'quiet'], off: ['quiet'] } } } });
  ok(mixed.ok && mixed.notes.join() === 'not checked: switched off in git (quiet)', 'OP1604: one check passed and another is switched off: released, and the second is named', JSON.stringify(mixed));
  ok((await ask(good(), { app_check: 'none' })).notes.length === 0, 'OP1604: nor does it say so when the check was read and passed');

  // a chart update is proved by its HelmRelease; that none of its pods runs is said
  const chart = zero => good(w => { const own = podsIn(w, 'network', 'traefik-'); for (const p of own) for (const c of p.status.conditions) c.lastTransitionTime = iso(T1 - 1200e3);
    if (!zero) return; w.pods.network.pods.items = w.pods.network.pods.items.filter(p => !own.includes(p));
    for (const c of w.controllers.deployments.items.filter(c => c.metadata.name.startsWith('traefik-'))) { c.spec.replicas = 0; for (const k of ['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas']) c.status[k] = 0; } });
  const CHART = { merge_commit: sha(4873), runs: [{ name: 'ghcr.io/traefik/helm/traefik', version: 'v42.4.0' }], app_check: 'none' }, up = await ask(chart(false), CHART), idle = await ask(chart(true), CHART);
  ok(up.ok && idle.ok && up.notes.join() === NONE && idle.notes.join() === `${NONE},no pod of it runs (zero replicas)`, 'OP1604: a chart update, and one of an app that is scaled to zero', JSON.stringify([up, idle]));
  // ... whose CronJobs name no version of the chart: their runs are not read, and the event and the log say so
  const timed = w => { hrOf(w, 'network/traefik-external').status.inventory.entries.push({ id: 'network_traefik-tool_batch_CronJob', v: 'v1' }); w.pods.network.cronjobs = { items: [{ metadata: { name: 'traefik-tool', namespace: 'network' }, spec: { suspend: true, schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { containers: [{ name: 'tool', image: 'docker.io/library/busybox:1' }] } } } } }, status: {} }] }; return w; };
  const UNREAD = 'a chart update: the runs of its CronJobs were not read', withCron = await ask(timed(chart(false)), CHART), other = await ask(good(w => { hrOf(w, 'media/seerr').status.inventory.entries.push({ id: 'media_seerr-side_batch_CronJob', v: 'v1' }); }));
  ok(withCron.ok && withCron.notes.join('|') === `${NONE}|${UNREAD}` && !withCron.checks.some(c => /^exercised/.test(c)) && !up.notes.includes(UNREAD) && other.ok && other.notes.length === 0, 'OP1604: a chart update of an app with a CronJob says that no run of it was read, and only then', JSON.stringify([withCron, other]));
  // ... not when the update names the image of the CronJob too: then its runs are read
  const mixed2 = await ask((w => { const cj = w.pods.network.cronjobs.items[0]; cj.spec.suspend = false; w.pods.network.jobs = { items: [{ metadata: { name: 'traefik-tool-1', namespace: 'network', creationTimestamp: '2026-11-13T12:00:00Z', ownerReferences: [{ kind: 'CronJob', name: 'traefik-tool' }] }, spec: cj.spec.jobTemplate.spec, status: { conditions: [{ type: 'Complete', status: 'True' }] } }] }; return w; })(timed(chart(false))), { ...CHART, runs: [...CHART.runs, { name: 'docker.io/library/busybox', version: '1' }] });
  ok(mixed2.ok && mixed2.notes.join('|') === NONE && mixed2.checks.some(c => /^exercised: pass /.test(c)), 'OP1604: ... not when the update names the image of that CronJob too', JSON.stringify(mixed2));
  // a merge that changes an app and the source of one of our own images: the app is what it changed in the cluster
  const wide2 = await ask(good(() => {}, { sha: 'b7'.repeat(20), at: '2026-11-13T12:30:00Z', subject: 'chore: two', pr: 9107, files: ['kubernetes/main/apps/media/seerr/app/helmrelease.yaml', 'scripts/audio-authoring/Dockerfile'] }), { merge_commit: 'b7'.repeat(20) });
  ok(wide2.ok && wide2.notes.join('|') === 'it changed the source of our own images (audio-authoring): not checked' && !wide2.checks.some(c => /^pin/.test(c)), 'OP1604: a merge that changes an app and one of our own images is judged by the app, and says so', JSON.stringify(wide2));
  const plan = { item: `renovate-pr:${'1'.repeat(24)}`, pr: 4873, status: 'check', entry: { item: `renovate-pr:${'1'.repeat(24)}`, pr: 4873, reason: 'healthy', evidence: 'https://example.com/note', ...CHART }, decision: { sha: DECIDED, at: iso(D0), by: { kind: 'hand', login: 'haynes-dev-bot[bot]' }, pr: 9100 }, attempt: 1, drill: false, back: false, digest: false };
  const told = R.decideRelease(plan, withCron, { repo: REPO, at: iso(T1), mode: 'dryrun', write: true }), { event: ofChart, ...rest } = told;
  ok(ofChart.reason === `released through #9100: healthy; ${NONE}; ${UNREAD}` && R.releaseLines({ ...rest, status: 'written' })[0].includes(`; ${UNREAD}; `), 'OP1604: ... in the reason of the event and in the log line', JSON.stringify([ofChart.reason, R.releaseLines({ ...rest, status: 'written' })]));

  // other apps are down: something shared may be broken, and one app's green says little
  const many = more => good(w => { w.ks.items.push(...checked(checkedIds.filter(id => !ksOf(w, id)))); w.gatusAt = (to, s) => minutes(to, s, 0, more); });
  const calm = await ask(many(() => '1')), storm = await ask(many((key, name, t) => (['comfyui', 'studio', 'outline', 'grafana'].includes(name) && t > T1 - 600e3 ? '0' : '1')));
  ok(calm.ok && !storm.ok && /^outside: waiting \(4 other apps failed together at .*: something shared may be down\)$/.test(storm.why), 'OP1604: no release while other apps fail together', JSON.stringify([calm.why, storm.why]));
  const hole = await ask(many((key, name, t) => (t > T1 - 1500e3 && t < T1 - 900e3 ? null : '1')));
  ok(!hole.ok && /^outside: unreadable \(no Gatus sample between /.test(hole.why), 'OP1604: nor while that cannot be read', JSON.stringify(hole.why));

  // a CronJob of the same image: it names the version, and the newest Job of that version since the held
  // merge (03:11:56Z) succeeded. None yet, one that failed, a suspended one: nobody knows if it works
  const ran = (made, cond, version = 'v3.5.2') => ({ metadata: { name: `seerr-tool-${made.slice(8, 13)}`, namespace: 'media', creationTimestamp: made, ownerReferences: [{ kind: 'CronJob', name: 'seerr-tool' }] }, spec: { template: { spec: { containers: [{ name: 'tool', image: `${NAME}:${version}` }] } } },
    status: { ...(cond === 'Complete' && { completionTime: iso(Date.parse(made) + 14e3) }), conditions: cond ? [{ type: cond, status: 'True', ...(cond === 'Failed' && { reason: 'BackoffLimitExceeded' }) }] : [] } });
  const tool = (version, jobs = [], edit = () => {}) => good(w => { w.pods.media.cronjobs = { items: [{ metadata: { name: 'seerr-tool', namespace: 'media' }, spec: { schedule: '0 3 * * *', jobTemplate: { spec: { template: { spec: { containers: [{ name: 'tool', image: `${NAME}:${version}` }] } } } } }, status: { lastSuccessfulTime: jobs.map(x => x.status.completionTime).filter(Boolean).sort().at(-1) } }] };
    w.pods.media.jobs = { items: jobs }; hrOf(w, 'media/seerr').status.inventory.entries.push({ id: 'media_seerr-tool_batch_CronJob', v: 'v1' }); edit(w); });
  const OLD = '2026-11-13T03:00:00Z', A = '2026-11-13T05:00:00Z', B = '2026-11-13T06:00:00Z', C = '2026-11-13T07:00:00Z', done = ran(A, 'Complete');
  const cron = await ask(tool('v3.4.0', [done])), cronOk = await ask(tool('v3.5.2', [done]));
  ok(!cron.ok && /^image: waiting \(CronJob media\/seerr-tool names .*v3\.4\.0, not v3\.5\.2\)$/.test(cron.why) && cronOk.ok && cronOk.checks.some(c => /^exercised: pass \(a CronJob counts by its newest Job since the held merge: CronJob media\/seerr-tool: Job seerr-tool-13T05 /.test(c)), 'OP1604: nor while a CronJob of it names another version', JSON.stringify([cron.why, cronOk.why]));
  // the same for an app that is a CronJob and nothing else; app_check "none" excuses none of it
  const alone = w => { hrOf(w, 'media/seerr').status.inventory.entries = [{ id: 'media_seerr-tool_batch_CronJob', v: 'v1' }]; const k = ksOf(w, 'media/seerr'); k.status.inventory.entries = k.status.inventory.entries.filter(e => !/gatus-ep/.test(e.id)); };
  const NEVER = 'no Job from the new template since the merge';
  for (const [name, jobs, re, edit = () => {}] of [['has not run since the merge', [], new RegExp(`waiting \\(.*${NEVER}`)], ['ran only before the merge', [ran(OLD, 'Complete')], new RegExp(`waiting \\(.*${NEVER}`)], ['ran since the merge with another version only', [ran(A, 'Complete', 'v3.5.1')], new RegExp(`waiting \\(.*${NEVER}`)], ['is running for the first time', [ran(A)], /waiting \(.*seerr-tool-13T05 from the new template is running/],
    ['failed three times', [ran(A, 'Failed'), ran(B, 'Failed'), ran(C, 'Failed')], /unreadable \(.*seerr-tool-13T07 from the new template failed/], ['failed, and worked until the merge', [ran(OLD, 'Complete', 'v3.5.1'), ran(A, 'Failed')], /fail \(.*seerr-tool-13T05 from the new template failed/], ['failed the last time', [done, ran(B, 'Failed')], /unreadable \(.*seerr-tool-13T06 from the new template failed/],
    ['is suspended, also after a success', [done], /unreadable \(.*is suspended/, w => { w.pods.media.cronjobs.items[0].spec.suspend = true; }], ['has Jobs that cannot be read', [done], /unreadable \(.*Jobs in media/, w => { w.fail = { jobs: true }; }]]) {
    const beside = await ask(tool('v3.5.2', jobs, edit)), only = await ask(tool('v3.5.2', jobs, w => { alone(w); edit(w); }), { app_check: 'none' });
    ok([beside, only].every(r => r?.ok === false && r.why.startsWith('exercised: ') && re.test(r.why)), `OP1604: no release while its CronJob ${name}, beside a healthy Deployment or alone`, JSON.stringify([beside, only]));
  }
  const again = [ran(A, 'Failed'), ran(B, 'Complete')], [healed, lone] = [await ask(tool('v3.5.2', again)), await ask(tool('v3.5.2', again, alone), { app_check: 'none' })];
  ok(healed.ok && lone.ok && lone.notes[0] === NONE, 'OP1604: a later Job that succeeded is enough', JSON.stringify([healed.why, lone]));
  // taken back: a Job of the old version from before the held merge proves nothing about now
  const OLDV = { runs: [{ name: NAME, version: 'v3.5.1' }] }, returned = jobs => ask(tool('v3.5.1', [ran(OLD, 'Complete', 'v3.5.1'), ran(A, 'Failed'), ...jobs], runs('v3.5.1')), OLDV);
  const [stale, works, broken] = [await returned([]), await returned([ran(B, 'Complete', 'v3.5.1')]), await returned([ran(B, 'Failed', 'v3.5.1')])];
  ok(!stale.ok && new RegExp(`^exercised: waiting \\(.*${NEVER}`).test(stale.why) && works.ok && !broken.ok && /^exercised: unreadable \(.*13T06 from the new template failed/.test(broken.why), 'OP1604: after a revert the old version must have run again since the held merge, and a failure of it holds the release', JSON.stringify([stale.why, works.why, broken.why]));
  ok(/^exercised: waiting /.test((await ask(tool('v3.5.2', [done]), { merged: undefined })).why), 'OP1604: without the time of the held merge no Job counts');

  // one version written in two ways (#4872, #5002): the places that say v3.5.0 run v3.5, and none of -ls1 does
  const spelt = (a, b, c = b) => tool(b, [ran(A, 'Complete', b)], w => { runs(a)(w); const p = seerr(w); p.spec.containers.push({ name: 'second', image: `${NAME}:${c}` }); p.status.containerStatuses.push({ ...p.status.containerStatuses[0], name: 'second', image: `${NAME}:${c}` }); });
  const asked2 = version => ({ runs: [{ name: NAME, version }] }), both = [await ask(spelt('v3.5', 'v3.5.0'), asked2('v3.5')), await ask(spelt('v3.5', 'v3.5.0'), asked2('v3.5.0')), await ask(spelt('v3.5.0', 'v3.5'), asked2('3.5'))];
  const not = [await ask(spelt('v3.5', 'v3.5.0-ls1'), asked2('v3.5')), await ask(spelt('v3.5', 'v3.5.0', 'v3.5.0-ls1'), asked2('v3.5')), await ask(spelt('v3.5', 'v3.5.0', 'v3'), asked2('v3.5'))];
  ok(both.every(r => r.ok) && not.every(r => !r.ok && /^image: /.test(r.why)), 'OP1604: v3.5 and v3.5.0 are one version for the pods, the CronJobs and their Jobs, and no other spelling is', JSON.stringify([...both, ...not].map(r => r.why)));

  // a digest: the tag beside it says nothing, for the pods and for the CronJob and its Jobs
  const [D1, D2] = ['7'.repeat(64), '8'.repeat(64)], AT = d => `v3.5.2@sha256:${d}`, pinned = (jobs = [ran(A, 'Complete', AT(D1))], named = D1) => tool(AT(named), jobs, w => { runs(AT(D1))(w); for (const c of seerr(w).status.containerStatuses) c.imageID = `${NAME}@sha256:${D1}`; });
  const digest = (version, w = pinned()) => ask(w, { digest: true, runs: [{ name: NAME, version }] });
  const [byDigest, byTag, wrong, cronOff, jobOff] = [await digest(D1.slice(0, 7)), await digest('v3.5.2'), await digest(D2), await digest(D1, pinned(undefined, D2)), await digest(D1, pinned([ran(A, 'Complete', AT(D2))]))];
  ok(byDigest.ok && [byTag, wrong, cronOff].every(r => !r.ok && /^image: /.test(r.why)) && /^image: unreadable /.test(byTag.why) && !jobOff.ok && /^exercised: waiting /.test(jobOff.why), 'OP1604: for an update of a digest only the digest counts', JSON.stringify([byDigest, byTag, wrong, cronOff, jobOff].map(r => r.why)));

  // the verdicts of the same tick are the same with and without the question
  const strip = r => JSON.stringify([r.memory, r.table, r.events, r.summary.evaluated, r.summary.deferred]), plain = await tick(good(), { prs: PRS }), asked = await tick(good(), { prs: PRS, deps: { release: async () => ({ ok: true, x: 1 }) } });
  ok(strip(plain) === strip(asked) && !('release' in plain) && asked.release.x === 1, 'OP1604: the question changes no verdict of the tick');
  const threw = await tick(good(), { prs: PRS, deps: { release: () => { throw new Error('boom'); } } });
  ok(strip(threw) === strip(plain) && threw.release.ok === false && threw.release.why === 'the check failed: boom', 'OP1604: nor does an error in it', JSON.stringify(threw.release));
  // the time budget: used before the Flux objects are read, by the verdicts before it, or between two of its own reads
  const spent = async (onlyPrs, slow) => { let t = T1; const w = good(), f = fake(w), json = gjOf(w); let own = false;
    const r = await V.verifyPhase({ rules: vrules({}), run: f.run, repo: REPO, now: T1, startedAt: T1, clock: () => t, onlyPrs, deps: { doc: V.docOf(views([PR]), { repo: REPO, rules, at: iso(T1), actor: null }), alertSubject: N.alertSubject,
      getJson: async url => { if (slow(own)) t = T1 + 151e3; return json(url); }, release: ctx => { own = true; return R.releaseFacts({ entry: { merge_commit: MERGE, runs: [{ name: NAME, version: 'v3.5.2' }] }, decision: { sha: DECIDED, at: iso(D0) } }, ctx); } } });
    return r.release; };
  const [inTime, before, within] = [await spent([PR], () => false), await spent([PR], own => !own), await spent([], () => true)];
  ok(inTime.ok && [before, within].every(r => r.ok === false && r.why === 'the time budget (150 s of the tick) was used') && (await ask(good(), {}, { startedAt: T1 - 151e3 })) === undefined, 'OP1604: no facts once the time budget is used', JSON.stringify([inTime.why, before, within]));
  ok((await ask(good(), {}, { cfg: { min_stable_seconds: 1 } })) === undefined, 'OP1604: nor with a broken configuration of the verifier');
}

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
