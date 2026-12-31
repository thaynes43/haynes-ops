#!/usr/bin/env node
// Self-test for the upgrade-night tick (OP512 step 1): the DRY-RUN GUARANTEE and the
// gates that must FAIL CLOSED.
//
// WHY THIS EXISTS
// ---------------
// The nightly lane is a CronJob whose dry-run must not be able to change anything but
// its own two ConfigMaps, and whose gates must never pass on a fact it could not read.
// Since story 752 its token can merge (ruling Q-548-02), so the guarantee is the code's:
// dry-run never reaches a GitHub write call. This test fails if a mutating gh, git,
// kubectl or flux verb can appear on the dry-run path (other than the lane's own PR record
// and retry box, story 549), or if a gate opens on a failed read:
//   1. statically: lane-classify.mjs and run-night.mjs start processes at exactly one
//      call site each (runReadOnly, writeLaneState); night-merge.mjs at three (writeLock,
//      callMerge, ghWrite), callMerge refuses every mode but live and hand before it
//      spawns, and ghWrite (story 549) sends only the lane's record and the retry box;
//      fetch() is GET-only; no mutating verb is spelled in the first two; git ships
//      dryrun, an empty class allowlist and the shepherd's token rights;
//   2. the read-only allowlist (isReadOnlyCommand) refuses every mutating shape;
//   3. the gate helpers against live-captured backup sources (per-source freshness
//      with the real schedules), the scoped Flux baseline and the state evidence;
//   4. dynamically: the real tick runs against stub gh/kubectl/git/flux/curl binaries,
//      a stub Prometheus and a fake of the lock ConfigMap. In dry-run the non-reads are
//      the lock's take and release and one server-side apply of upgrade-lane-state, and
//      no gh write is made even with a write token and the class allowlisted; every
//      failed read is a named blocker; pause stops the tick; an unknown mode or class is
//      refused before a single command runs. Live mode merges once, pinned to the head,
//      only when every condition holds, and refuses each one that does not;
//   6. story 549 through the tick against a stubbed GitHub: one record per PR, no write
//      when nothing changed, the per-tick retry cap, the ledger before the box, a second
//      failure that blocks, a refused write, a changed body or head, a forged record, the
//      token, a local run, the halt and a pause; and, after the review of 2aa270e4, F1 a
//      PR refused at the write hands the slot on (and the reads are bounded), F2 a workflow
//      run queued for the head, F4 a denial halts the next tick, F5 a pause before a record
//      write, F6 an intent left by an interrupted Job and an unwritable ledger, and F8 an
//      overlapping writer (the ledger's resourceVersion) makes no tick;
//   5. the settle gate (story 551) through the tick: a merge to kubernetes/** 10 minutes
//      earlier is the one blocker on an otherwise clean PR inside the window, the
//      2026-11-10 shepherd merges (fixtures/settle-20261110.json) make every candidate
//      wait until Flux settled, each read fails closed, and live mode does not merge.
//
// Usage: node scripts/upgrade-agent/lane-night-dryrun-selftest.mjs [--part 1/4]
// Requires: node 24. No network (one loopback listener), no cluster access.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillHistory } from './fixtures/full-history.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RES = join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources');
const L = await import(join(RES, 'lane-classify.mjs'));
const N = await import(join(RES, 'run-night.mjs'));
const M = await import(join(RES, 'night-merge.mjs'));
const RF = await import(join(RES, 'record-format.mjs'));
const History = await import(join(RES, 'upgrade-history.mjs'));
const Verify = await import(join(RES, 'night-verify.mjs'));
const fx = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/lane-queue-20261109.json'), 'utf8'));
const bk = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/lane-backup-sources-20261110.json'), 'utf8'));
const rebase = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/lane-rebase-pairs-20261110.json'), 'utf8'));
const gx = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/lane-gates-20261110.json'), 'utf8'));
const rules = L.loadRules(join(RES, 'upgrade-rules.json'));
const controllers755 = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/controllers-755.json'), 'utf8'));
const SSA = ['apply', '--server-side', '--field-manager=upgrade-night', '--force-conflicts', '-o', 'json', '-f', '-'];

let fails = 0, passes = 0;
const ok = (cond, name, detail = '') => { if (cond) passes++; else { fails++; console.log(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`); } };
const T = s => Date.parse(s);
const H = 3600e3;

// ── parts (OP1638) ──────────────────────────────────────────────────────────
// Each tick below starts some 60 processes, so one run of all of them takes up to 15 minutes in
// CI. `--part 2/4` runs the sections of part 2 only; without it every section runs. A section is
// `await part(2, '<its name>', async () => { … })`, so it is in exactly one part. Every run
// passes every section, also the ones it leaves to another part, and fails on a wrong part
// number, a name used twice, a section inside another one and a section that checks nothing.
// CI takes the total from its matrix, and a total that is not PARTS is refused: a part without
// a job turns the others red. Code outside the sections runs in every part, and a section uses
// nothing that another section left.
const PARTS = 4;
const option = process.argv.slice(2).join(' ');
const only = option === '' ? null : Number(new RegExp(`^--part ([1-${PARTS}])/${PARTS}$`).exec(option)?.[1]);
if (Number.isNaN(only)) { console.error(`REFUSED: "${option}" is not --part 1/${PARTS} to --part ${PARTS}/${PARTS}`); process.exit(2); }
const sections = new Set();
let inside = null, own = 0;
const part = async (number, name, run) => {
  const wrong = !Number.isInteger(number) || number < 1 || number > PARTS ? `its part is ${number}, not 1 to ${PARTS}`
    : sections.has(name) ? 'its name is used twice' : inside ? `it starts inside "${inside}"` : null;
  if (wrong) return ok(false, `section "${String(name).split('\n')[0]}": ${wrong}`);
  sections.add(name);
  if (only !== null && number !== only) return;
  const before = passes + fails, start = performance.now();
  inside = name; await run(); inside = null;
  const checks = passes + fails - before; own += checks;
  if (!checks) ok(false, `section "${name}" checks nothing`);
  console.log(`part ${number}: ${checks} checks in ${((performance.now() - start) / 1000).toFixed(1)} s: ${name}`);
};

// ── 1. static ───────────────────────────────────────────────────────────────
const strip = s => s.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
const night = strip(readFileSync(join(RES, 'run-night.mjs'), 'utf8'));
const classify = strip(readFileSync(join(RES, 'lane-classify.mjs'), 'utf8'));
const count = (s, re) => (s.match(re) || []).length;
for (const [name, src] of [['run-night.mjs', night], ['lane-classify.mjs', classify]]) {
  ok(count(src, /\bspawnSync\s*\(/g) === 1, `${name}: exactly one spawnSync call site`, `found ${count(src, /\bspawnSync\s*\(/g)}`);
  ok(!/(?<![.\w])(execSync|execFileSync|execFile|exec|spawn|fork)\s*\(/.test(src.replace(/spawnSync\s*\(/g, '')), `${name}: no other process API`);
  ok(!/from 'node:child_process'/.test(src) || /import \{ spawnSync \} from 'node:child_process'/.test(src), `${name}: child_process imports spawnSync only`);
  ok(!/['"](git|flux|curl|helm)['"]/.test(src), `${name}: never runs git, flux, curl or helm`);
}
ok(/runReadOnly[\s\S]*?if \(!isReadOnlyCommand\(cmd, argv\)\) throw[\s\S]*?spawnSync\(cmd, argv/.test(classify), 'lane-classify.mjs: the spawn sits behind isReadOnlyCommand');
ok(/function writeLaneState\(manifest, manager = 'upgrade-night'\)[\s\S]*?m\.name !== STATE\.name[\s\S]*?!\['upgrade-night', LEDGER_MANAGER, VERIFY_MANAGER, SUMMARY_MANAGER, ACTIVITY_MANAGER\]\.includes\(manager\)[\s\S]*?throw new Error[\s\S]*?spawnSync\('kubectl', \['apply', '--server-side', `--field-manager=\$\{manager\}`, '--force-conflicts', '-o', 'json', '-f', '-'\]/.test(night), "run-night.mjs: the spawn is writeLaneState's server-side apply, after the name and field-manager checks");
// story 554: the one write outside upgrade-lane-state is the summary's delivery copy, morning_* keys of upgrade-orphan-report only
ok(/const delivery = manager === SUMMARY_MANAGER && m\.name === DELIVERY\.name && m\.namespace === DELIVERY\.namespace[\s\S]*?every\(\(\[k, v\]\) => DELIVERY_KEYS\.includes\(k\) && typeof v === 'string'\)/.test(night)
  && /const DELIVERY = \{ name: 'upgrade-orphan-report', namespace: 'upgrade-agent' \};/.test(night) && /\(!delivery && \(m\.name !== STATE\.name \|\| m\.namespace !== STATE\.namespace\)\)/.test(night),
  "run-night.mjs (story 554): writeLaneState also writes the morning summary's delivery copy: upgrade-orphan-report, the summary's field manager, morning_* keys only");
ok(/const LEDGER_MANAGER = 'upgrade-night-ledger';/.test(night) && /\(manager === LEDGER_MANAGER\) !== \(Object\.keys\(manifest\.data \|\| \{\}\)\.join\(\) === 'retry_ledger'\)/.test(night), 'run-night.mjs (story 549): the ledger field manager writes data.retry_ledger and nothing else, and the tick\'s manager never writes it');
ok(/const STATE = \{ name: 'upgrade-lane-state', namespace: 'upgrade-agent' \}/.test(night), 'run-night.mjs: the state object name is a constant');
ok(/\(manager === VERIFY_MANAGER\) !== VERIFY_KEYS\.includes\(Object\.keys\(manifest\.data \|\| \{\}\)\.sort\(\)\.join\(\)\)/.test(night) && /manager !== VERIFY_MANAGER && Object\.keys\(manifest\.data \|\| \{\}\)\.some\(k => \/\^verify\/\.test\(k\)\)/.test(night)
  && /if \(ver\.memory && !ver\.summary\.error\) \{\s*try \{ verifyOK = writeLaneState\(verifyManifest\(ver\.memory, ver\.table\), VERIFY_MANAGER\)\.ok; \}/.test(night) && night.indexOf('writeLaneState(verifyManifest(') > night.indexOf('const ok = writeLaneState(stateManifest('), 'run-night.mjs (story 553, L3): data.verify only under upgrade-night-verify, written last and only when the verifier gave a memory');
ok(count(night, /\bfetch\s*\(/g) === 1 && /fetch\(url, \{ method: 'GET'/.test(night), 'run-night.mjs: one fetch, GET only');
ok(count(classify, /\bfetch\s*\(/g) === 0, 'lane-classify.mjs: no fetch');
// 'patch' is left out: it is also a Renovate update type in lane-classify.mjs; kubectl
// patch and gh api -X PATCH are covered by the allowlist cases in section 2.
const MUTATING = /['"](merge|comment|edit|close|reopen|review|ready|lock|unlock|push|commit|checkout|switch|branch|tag|reset|rebase|annotate|label|replace|delete|create|scale|rollout|exec|cp|run|set|taint|cordon|drain|reconcile|suspend|resume|POST|PUT|DELETE)['"]/g;
const classifyCommands = classify.replace("type === 'commit' && mode === '160000'", 'false');
ok(!MUTATING.test(classifyCommands), 'lane-classify.mjs: no mutating verb literal', String(classifyCommands.match(MUTATING)));
ok(!(night.match(MUTATING) || []).length, 'run-night.mjs: no mutating verb literal', String(night.match(MUTATING)));
ok(count(night, /['"]apply['"]/g) === 1, "run-night.mjs: 'apply' appears once (writeLaneState)");
ok(/const MODES = \['dryrun', 'live'\];/.test(night) && /if \(!MODES\.includes\(MODE\) \|\| LIVE\.unknown\.length\) \{[\s\S]*?process\.exit\(3\)/.test(night) && night.indexOf('!MODES.includes(MODE)') < night.indexOf('readFileSync(tokenFile'), 'run-night.mjs: the mode and allowlist refusal comes before any read');
ok(!/900 \* 1024/.test(night) && /MAX_STATE_BYTES = 768 \* 1024/.test(night), 'run-night.mjs: state size budget is 768 KiB under the 1 MiB object limit');

// story 752: dry-run can never reach the merge call (night-merge.mjs)
const merge = strip(readFileSync(join(RES, 'night-merge.mjs'), 'utf8'));
ok(count(merge, /\bspawnSync\s*\(/g) === 3, 'night-merge.mjs: exactly three spawnSync call sites (writeLock, callMerge, ghWrite)', `found ${count(merge, /\bspawnSync\s*\(/g)}`);
{
  // story 549: ghWrite is the one spawn for the lane's PR records and the retry box; it
  // sends gh api --method POST|PATCH <path> --input - after its refusals, and is reached
  // only from runRetry and writePrRecords, never from the merge step or the hand run
  const gw0 = merge.indexOf('export function ghWrite(');
  const gw = merge.slice(gw0, merge.indexOf('\n}\n', gw0));
  ok(gw0 > 0 && /if \(!GH_WRITE_KINDS\.includes\(kind\)\) throw/.test(gw) && /if \(a\?\.repo !== REPO\) throw/.test(gw) && gw.indexOf('throw') < gw.indexOf("spawnSync('gh', argv"), 'night-merge.mjs: ghWrite refuses an unknown kind or repository before its gh spawn');
  ok(/const argv = \['api', '--method', method, path, '--input', '-'\];/.test(gw) && /input: JSON\.stringify\(\{ body \}\)/.test(gw) && [...gw.matchAll(/method = '([A-Z]+)'/g)].map(m => m[1]).every(x => ['POST', 'PATCH'].includes(x)), 'night-merge.mjs: ghWrite sends gh api --method POST|PATCH <path> --input - with { body } only');
  ok(/export const GH_WRITE_KINDS = Object\.freeze\(\['record-create', 'record-edit', 'record-demote', 'retry-box'\]\);/.test(merge), 'night-merge.mjs: the four write kinds are a frozen constant');
  const callers = [...merge.matchAll(/\bwrite = ghWrite\b/g)].length;
  ok(callers === 2 && count(merge, /(?<!function )\bghWrite\(/g) === 0, 'night-merge.mjs: ghWrite is reached only as the default writer of runRetry and writePrRecords', `${callers} default writers, ${count(merge, /(?<!function )\bghWrite\(/g)} direct calls`);
  const lm2 = merge.slice(merge.indexOf('export function laneMergeStep('), merge.indexOf('// ── CLI'));
  const hr2 = merge.slice(merge.indexOf('export function handRun('), merge.indexOf('async function main('));
  ok(!/ghWrite|writePrRecords|runRetry/.test(lm2 + hr2), 'night-merge.mjs: the merge step and the hand run never write a record or tick a box');
  ok(!/ghWrite|callMerge/.test(night) && count(night, /M\.runRetry\(/g) === 1 && count(night, /M\.writePrRecords\(/g) === 2 && night.indexOf('M.writePrRecords({ items: t.items') > night.indexOf('summary.pr_records = '), 'run-night.mjs: one runRetry call and two writePrRecords calls (the open records, then the terminal mirrors of story 593), no direct GitHub write');
}
{
  const open = merge.slice(merge.indexOf('export function openRevert('), merge.indexOf('export const GH_WRITE_KINDS'));
  const guard = open.indexOf("mode !== 'live' || !token?.can_merge");
  ok(guard >= 0 && guard < open.indexOf("spawn('gh',") &&
    [...open.matchAll(/\bpost\('([^']+)'/g)].map(x => x[1]).join() === 'git/trees,git/commits,git/refs,pulls' &&
    open.includes("`repos/${REPO}/${path}`"), 'OP753: the revert opener restricts its POSTs to four fixed routes in the lane repository and gates them on live mode and permissions');
  const remaining = merge.replace("spawn('gh', ['api', '--method', 'POST',", '');
  ok(!/(?<![.\w])(execSync|execFileSync|execFile|exec|spawn|fork)\s*\(/.test(remaining) && /import \{ spawnSync \} from 'node:child_process'/.test(merge),
    'night-merge.mjs: no other process API beyond the approved spawnSync calls and the injectable revert opener');
}
ok(!/['"](git|flux|curl|helm)['"]/.test(merge) && count(merge, /\bfetch\s*\(/g) === 0, 'night-merge.mjs: never runs git, flux, curl or helm, and fetches nothing');
ok(/function writeLock\(verb, manifest, env\) \{[\s\S]*?m\.name !== LOCK\.name[\s\S]*?throw new Error[\s\S]*?spawnSync\('kubectl', \[verb, '-f', '-', '-o', 'json'\]/.test(merge), "night-merge.mjs: the kubectl spawn is writeLock's create/replace, after the lock-name check");
ok(/const LOCK = Object\.freeze\(\{ name: 'upgrade-change-lock', namespace: 'upgrade-agent' \}\)/.test(merge), 'night-merge.mjs: the lock object name is a constant');
const cm0 = merge.indexOf('export function callMerge(');
const cmBody = merge.slice(cm0, merge.indexOf('\n}\n', cm0));
ok(cm0 > 0 && /^[\s\S]*?\{\s*if \(mode !== 'live' && mode !== 'hand'\) throw new Error/.test(cmBody) && cmBody.indexOf("mode !== 'live' && mode !== 'hand'") < cmBody.indexOf("spawnSync('gh', argv"), "night-merge.mjs: callMerge's first statement refuses every mode but live and hand, before its gh spawn");
ok(count(merge, /(?<!function )\bcallMerge\(\{/g) === 2, 'night-merge.mjs: callMerge is called at exactly two sites (the lane, the hand CLI)', `found ${count(merge, /(?<!function )\bcallMerge\(\{/g)}`);
{
  const lm = merge.slice(merge.indexOf('export function laneMergeStep('), merge.indexOf('// ── CLI'));
  const guard = lm.indexOf("if (mode !== 'live') { v.verdict = clean ? 'would-merge' : 'refused'; v.merge_call = 'not reached (dry-run)'; out.verdict = v; return out; }");
  ok(guard > 0 && guard < lm.indexOf('callMerge({'), 'night-merge.mjs: laneMergeStep returns before callMerge whenever mode is not live');
  const hr = merge.slice(merge.indexOf('export function handRun('), merge.indexOf('async function main('));
  ok(hr.indexOf('if (!opt.merge || !out.ok)') > 0 && hr.indexOf('if (!opt.merge || !out.ok)') < hr.indexOf('callMerge({'), 'night-merge.mjs: the hand CLI returns before callMerge on --check-only or a refusal');
}
ok(!/callMerge/.test(night) && count(night, /M\.laneMergeStep\(/g) === 1, 'run-night.mjs: never calls callMerge itself; one laneMergeStep call');
ok(!/--admin|--auto\b|'--force'/.test(merge.replace(/BYPASS_FLAGS = Object\.freeze\(\[[^\]]*\]\)/, '').replace(/\/\^--\(admin\|auto\|force\)\//, '')), 'night-merge.mjs: no bypass flag outside the refusal list');
{
  // what git ships (story 752): dryrun and an empty class allowlist (story 556 changes
  // these together with this test), and a night token with exactly the shepherd's rights
  // (Tom's ruling Q-548-02). The token can merge, so the guarantee is that dry-run never
  // reaches a GitHub write call (the checks above and the stub runs below).
  const hrl = readFileSync(join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/helmrelease.yaml'), 'utf8');
  const nightCtl = hrl.slice(hrl.indexOf('      upgrade-night:'), hrl.indexOf('    defaultPodOptions:'));
  ok(/\n\s+UPGRADE_NIGHT_MODE: dryrun\n/.test(nightCtl) && /\n\s+UPGRADE_NIGHT_LIVE_CLASSES: ""\n/.test(nightCtl), 'helmrelease: git ships UPGRADE_NIGHT_MODE dryrun and an empty UPGRADE_NIGHT_LIVE_CLASSES');
  ok(/\n\s+UPGRADE_NIGHT_REVERT_DRILL_PR: ""\n/.test(nightCtl) && !/UPGRADE_NIGHT_PILOT_(PR|HEAD|NIGHT)/.test(nightCtl) &&
    rules.night.verify.write_history_events === false && rules.night.claim.write === false, 'OP1236: production has no drill, pilot pin, verdict writes or claim writes');
  const perms = [...nightCtl.matchAll(/GITHUB_BOT_TOKEN_PERMISSIONS: '([^']*)'/g)].map(m => m[1]);
  const shepherdCtl = hrl.slice(hrl.indexOf('      upgrade-shepherd:'), hrl.indexOf('      triage:'));
  ok(perms.length === 1 && perms[0] === '{"contents":"write","pull_requests":"write","checks":"read"}' && shepherdCtl.includes(`GITHUB_BOT_TOKEN_PERMISSIONS: '${perms[0]}'`), "helmrelease: the upgrade-night token has exactly the shepherd's rights: contents and pull_requests write, checks read (ruling Q-548-02)", JSON.stringify(perms));
  ok(M.tokenPermissions(perms[0]).can_merge === true && M.tokenPermissions(perms[0]).why === null, 'the merge step accepts exactly that token');
  const deadline = [...hrl.matchAll(/activeDeadlineSeconds: (\d+)/g)];
  ok(deadline.length === 1 && hrl.indexOf('activeDeadlineSeconds') > hrl.indexOf('      upgrade-night:') && Number(deadline[0][1]) <= rules.night.change_lock.lease_seconds && Number(deadline[0][1]) < 900, "helmrelease: only upgrade-night has activeDeadlineSeconds, at most the lock's lease and under the 15-minute period", JSON.stringify(deadline.map(m => m[1])));
  ok(!/NODE_OPTIONS|--import|FAKE_NOW|UPGRADE_NIGHT_NOW|test-fake-clock/.test(nightCtl), 'helmrelease: the upgrade-night controller sets no test clock (UPGRADE_NIGHT_NOW, FAKE_NOW, NODE_OPTIONS or --import)');
  ok(/> \/creds\/gh_token_permissions/.test(nightCtl) && !/gh_token_permissions/.test(hrl.slice(0, hrl.indexOf('      upgrade-night:'))), 'helmrelease: only the upgrade-night mint-token records its permission names');
}

// Story 755 grants exactly the reviewed reads, to one account; no shared-role edit.
{
  const docs = readFileSync(join(RES, '../rbac.yaml'), 'utf8').split(/^---\s*$/m);
  const role = docs.find(d => /kind: ClusterRole\n/.test(d) && /name: upgrade-shepherd-workload-read/.test(d)) || '';
  const binding = docs.find(d => /kind: ClusterRoleBinding\n/.test(d) && /name: upgrade-shepherd-workload-read/.test(d)) || '';
  ok(/apiGroups: \[apps\]\s+resources: \[deployments, statefulsets, daemonsets\]\s+verbs: \[get, list\]/.test(role), '755 RBAC: get/list only on the three apps controllers');
  ok(/apiGroups: \[""\]\s+resources: \[persistentvolumeclaims\]\s+verbs: \[get, list\]/.test(role) && (role.match(/apiGroups:/g) || []).length === 2, '755 RBAC: the second and only other rule is core claims get/list');
  ok(/roleRef:\s+apiGroup: rbac.authorization.k8s.io\s+kind: ClusterRole\s+name: upgrade-shepherd-workload-read\s+subjects:\s+- kind: ServiceAccount\s+name: upgrade-shepherd\s+namespace: upgrade-agent\s*$/.test(binding), '755 RBAC: bound only to upgrade-agent/upgrade-shepherd');
}

// ── 2. the allowlist ──────────────────────────────────────────────────────────
const refused = [
  ['gh', ['pr', 'merge', '1', '--squash']], ['gh', ['pr', 'comment', '1', '-b', 'x']], ['gh', ['pr', 'edit', '1', '--add-label', 'x']],
  ['gh', ['pr', 'close', '1']], ['gh', ['pr', 'review', '1', '--approve']], ['gh', ['pr', 'ready', '1']], ['gh', ['pr', 'create']],
  ['gh', ['issue', 'comment', '1', '-b', 'x']], ['gh', ['issue', 'edit', '1']], ['gh', ['label', 'create', 'x']], ['gh', ['repo', 'edit']],
  ['gh', ['api', '-X', 'POST', 'repos/x/y/issues/1/comments']], ['gh', ['api', '--method', 'PATCH', 'repos/x/y/pulls/1']],
  ['gh', ['api', '--method=PUT', 'repos/x/y/pulls/1/merge']], ['gh', ['api', '-XDELETE', 'repos/x/y/git/refs/heads/z']],
  ['gh', ['api', 'repos/x/y/issues/1/comments', '-f', 'body=x']], ['gh', ['api', 'repos/x/y/issues/1/labels', '-F', 'labels[]=x']],
  ['gh', ['api', 'repos/x/y/pulls/1', '--input', 'f.json']], ['gh', ['api', 'graphql', '-f', 'query=mutation{}']], ['gh', ['api', 'graphql']],
  ['gh', ['workflow', 'run', 'x']], ['gh', ['run', 'rerun', '1']], ['gh', ['auth', 'login']],
  ['git', ['push', 'origin', 'HEAD']], ['git', ['commit', '-m', 'x']], ['git', ['checkout', '-b', 'x']], ['git', ['log']],
  ['kubectl', ['apply', '-f', '-']], ['kubectl', SSA], ['kubectl', ['-n', 'x', 'patch', 'cm', 'y']], ['kubectl', ['create', 'configmap', 'x']],
  ['kubectl', ['delete', 'pod', 'x']], ['kubectl', ['annotate', 'es', 'x', 'force-sync=1']], ['kubectl', ['replace', '-f', '-']],
  ['kubectl', ['rollout', 'restart', 'deploy/x']], ['kubectl', ['exec', 'x', '--', 'sh']], ['kubectl', ['-n', 'get', 'apply']],
  ['kubectl', ['label', 'pod', 'x', 'a=b']], ['kubectl', ['edit', 'cm', 'x']], ['kubectl', ['scale', 'deploy/x', '--replicas=0']],
  ['flux', ['reconcile', 'ks', 'x']], ['flux', ['get', 'ks']], ['curl', ['-X', 'POST', 'http://x']], ['sh', ['-c', 'gh pr merge 1']],
];
for (const [c, a] of refused) ok(!L.isReadOnlyCommand(c, a), `allowlist refuses: ${c} ${a.join(' ')}`);
const allowed = [
  ['gh', ['pr', 'list', '-R', 'x/y', '--state', 'open']], ['gh', ['pr', 'view', '1', '-R', 'x/y', '--json', 'files']],
  ['gh', ['api', '--paginate', '--slurp', 'repos/x/y/issues/1/comments?per_page=100']], ['gh', ['api', 'repos/x/y/contents/.renovate/holds.json5?ref=main']],
  ['gh', ['api', '-X', 'GET', 'repos/x/y/pulls']], ['kubectl', ['get', 'configmaps', '-n', 'upgrade-agent', '-o', 'json']],
  ['kubectl', ['-n', 'x', 'get', 'pods']], ['kubectl', ['get', 'kustomizations.kustomize.toolkit.fluxcd.io', '-A', '-o', 'json']],
];
for (const [c, a] of allowed) ok(L.isReadOnlyCommand(c, a), `allowlist allows: ${c} ${a.join(' ')}`);
L.readPilotQueue('PR_fixture', (cmd, argv) => {
  ok(L.isReadOnlyCommand(cmd, argv), 'allowlist admits the fixed pilot queue query with a bound node ID');
  for (const changed of [
    argv.map((arg, i) => i === 3 ? 'query=mutation{}' : arg),
    argv.map((arg, i) => i === 5 ? 'id=@other-file' : arg),
    [...argv, '--input', '-'],
  ]) ok(!L.isReadOnlyCommand(cmd, changed), 'allowlist rejects changes to the fixed pilot queue request');
  return '{}';
});
let threw = false;
try { L.runReadOnly('gh', ['pr', 'merge', '1']); } catch (e) { threw = /refused non-read command/.test(e.message); }
ok(threw, 'runReadOnly throws before running a refused command');

// ── 3. gate helpers ───────────────────────────────────────────────────────────
{
  const p = (e, h) => ok(N.cronPeriodMs(e) === h * H, `cron period ${e} = ${h}h`, String(N.cronPeriodMs(e) / H));
  p('0 0 * * *', 24); p('0 0 * * 0', 168); p('30 2 * * *', 24); p('@daily', 24); p('0 0 2 * * *', 24); p('0 */4 * * *', 4);
  ok(N.cronPeriodMs('every day') === null && N.cronPeriodMs('0 0 * JAN *') === null, 'unparseable cron -> null');

  const rs = n => structuredClone(bk.replicationsources.find(r => r.metadata.name === n));
  const D = 24 * H;
  // VolSync `0 0 * * *` runs at 05:00Z here (live: lastSyncTime 05:00:52Z, nextSyncTime 05:00:00Z)
  const mq = rs('mosquitto-aws');
  ok(mq.spec.trigger.schedule === '0 0 * * *' && mq.status.nextSyncTime.endsWith('T05:00:00Z') && /T05:00:\d\dZ$/.test(mq.status.lastSyncTime), 'live: VolSync 0 0 * * * is evaluated as 05:00Z');
  ok(N.volsyncFresh(mq, T('2026-11-10T00:55:00Z'), D).pass, 'mosquitto: the evening after its 05:00Z sync is fresh');
  ok(!N.volsyncFresh(mq, T('2026-11-10T07:00:00Z'), D).pass, "mosquitto: tonight's 05:00Z run with no new sync is not fresh");
  const mq2 = structuredClone(mq); mq2.status.lastSyncTime = '2026-11-10T05:00:49Z'; mq2.status.nextSyncTime = '2026-11-11T05:00:00Z';
  ok(N.volsyncFresh(mq2, T('2026-11-10T07:00:00Z'), D).pass, "mosquitto: after tonight's sync it is fresh");
  const mq3 = structuredClone(mq2); mq3.status.latestMoverStatus.result = 'Failed';
  ok(!N.volsyncFresh(mq3, T('2026-11-10T07:00:00Z'), D).pass, 'a failed last sync is not fresh');
  const px = rs('plex-aws');
  ok(px.spec.trigger.schedule === '0 0 * * 0', 'live: plex-aws is weekly');
  ok(!N.volsyncFresh(px, T('2026-11-10T07:00:00Z'), D).pass, 'weekly plex-aws is blocked on a weeknight');
  ok(N.volsyncFresh(px, T('2026-11-08T07:00:00Z'), D).pass, 'weekly plex-aws passes on its own night');
  const oa = rs('openproject-assets-aws');
  ok(oa.spec.trigger.schedule === '30 2 * * *', 'live: openproject-assets-aws is 30 2 * * *');
  ok(N.volsyncFresh(oa, T('2026-11-10T07:00:00Z'), D).pass, 'openproject-assets: before its 07:30Z run, the last one is fresh');
  ok(!N.volsyncFresh(oa, T('2026-11-10T07:45:00Z'), D).pass, 'openproject-assets: after its 07:30Z run with no new sync is not fresh');
  const nosched = structuredClone(mq); delete nosched.spec.trigger.schedule;
  ok(!N.volsyncFresh(nosched, T('2026-11-10T00:55:00Z'), D).pass, 'a ReplicationSource with no schedule is not fresh');

  const sb = bk.scheduledbackups, b = bk.backups;
  const pg = b.find(x => x.metadata.name.startsWith('postgres-2026'));
  ok(pg.metadata.creationTimestamp === '2026-11-09T05:00:00Z' && pg.status.stoppedAt.startsWith('2026-11-09T00:0'), 'live: postgres16 Backup created 05:00Z reports stoppedAt 00:0xZ (local time stamped Z)');
  ok(sb.find(s => s.spec.cluster.name === 'postgres16').spec.schedule === '@daily', 'live: postgres16 is @daily');
  ok(N.cnpgFresh('database/postgres16', sb, b, T('2026-11-09T07:00:00Z'), D).pass, 'postgres16 (@daily, stoppedAt mislabelled 00:01Z) is fresh after its 05:00Z run');
  ok(N.cnpgFresh('database/postgres16-pgvecto', sb, b, T('2026-11-09T07:00:00Z'), D).pass, 'postgres16-pgvecto (@daily, stoppedAt 05:02Z) is fresh');
  ok(N.cnpgFresh('downloads/ytdrivarr-postgres16', sb, b, T('2026-11-09T07:00:00Z'), D).pass, 'ytdrivarr-postgres16 (@daily, stoppedAt 00:00Z) is fresh');
  ok(sb.find(s => s.spec.cluster.name === 'openproject-db').spec.schedule === '0 0 2 * * *', 'live: openproject-db is 0 0 2 * * *');
  ok(N.cnpgFresh('frontend/openproject-db', sb, b, T('2026-11-09T08:00:00Z'), D).pass, 'openproject-db is fresh after its 07:00Z run');
  const sb2 = structuredClone(sb); sb2.find(s => s.spec.cluster.name === 'postgres16').status.lastScheduleTime = '2026-11-10T05:00:00Z';
  ok(!N.cnpgFresh('database/postgres16', sb2, b, T('2026-11-10T06:00:00Z'), D).pass, "postgres16: tonight's scheduled run with no completed Backup is not fresh");
  ok(!N.cnpgFresh('database/postgres16', sb, b, T('2026-11-10T06:00:00Z'), D).pass, 'postgres16: a Backup older than 24h is not fresh');
  ok(!N.cnpgFresh('database/nope', sb, b, T('2026-11-09T07:00:00Z'), D).pass, 'a cluster with no ScheduledBackup is not fresh');

  // Story 755: the clock and the configured window, never a real wait.
  const window = N.backupWindow(T('2026-11-10T06:45:00Z'), rules.night);
  const assets = rs('openproject-assets-aws');
  const assetsWait = N.volsyncFresh(assets, T('2026-11-10T06:45:00Z'), D, window);
  ok(!assetsWait.pass && assetsWait.blocker.startsWith('backup-due-in-window: frontend/openproject-assets-aws runs at 02:30'), "755: at 01:45 New York yesterday's assets sync cannot cross tonight's 02:30 run", JSON.stringify(assetsWait));
  assets.status.lastSyncTime = '2026-11-10T07:30:52Z'; assets.status.nextSyncTime = '2026-11-11T07:30:00Z';
  ok(N.volsyncFresh(assets, T('2026-11-10T07:31:00Z'), D, window).pass, '755: assets pass after the run inside the window completes');
  const dbWait = N.cnpgFresh('frontend/openproject-db', sb, b, T('2026-11-10T06:45:00Z'), D, window);
  ok(!dbWait.pass && dbWait.blocker.startsWith('backup-due-in-window: frontend/openproject-db runs at 02:00'), "755: at 01:45 New York yesterday's completed database backup cannot cross 02:00", JSON.stringify(dbWait));
  const sbDone = structuredClone(sb); sbDone.find(x => x.metadata.name === 'openproject-db').status.lastScheduleTime = '2026-11-10T07:00:00Z';
  const dbDone = structuredClone(b.find(x => x.spec.cluster.name === 'openproject-db')); dbDone.metadata.creationTimestamp = '2026-11-10T07:00:00Z';
  ok(N.cnpgFresh('frontend/openproject-db', sbDone, [...b, dbDone], T('2026-11-10T07:01:00Z'), D, window).pass, '755: database passes on its completed 02:00 run');
  ok(!N.cnpgFresh('frontend/openproject-db', sb, [...b, dbDone], T('2026-11-10T07:01:00Z'), D, window).pass, '755: a Backup alone does not prove the ScheduledBackup advanced');
  const wrongSource = structuredClone(dbDone); wrongSource.metadata.labels['cnpg.io/scheduled-backup'] = 'another-schedule';
  ok(!N.cnpgFresh('frontend/openproject-db', sbDone, [...b, wrongSource], T('2026-11-10T07:01:00Z'), D, window).pass, "755: another schedule's success cannot substitute for this run");
  for (const expr of ['unreadable', '0 0 * *', '60 0 * * *', '0 24 * * *', '*/0 * * * *', '0 0 3-1 * *', '0 0 * JAN *']) {
    const x = rs('mosquitto-aws'); x.spec.trigger.schedule = expr;
    ok(N.volsyncFresh(x, T('2026-11-10T06:45:00Z'), D, window).blocker.startsWith('unreadable:'), `755: invalid VolSync schedule ${expr} is unreadable`);
  }
  const badSb = structuredClone(sb); badSb.find(x => x.metadata.name === 'openproject-db').spec.schedule = '0 2 * * *';
  ok(N.cnpgFresh('frontend/openproject-db', badSb, b, T('2026-11-10T06:45:00Z'), D, window).blocker.startsWith('unreadable:'), '755: CNPG needs seconds first; five numeric fields are unreadable');
  const seconds = N.backupCron('17 0 2 * * *', true, 'America/New_York');
  ok(seconds.matches(T('2026-11-10T07:00:17Z')) && !seconds.matches(T('2026-11-10T07:00:00Z')), '755: CNPG seconds are honored, never discarded');
  const explicit = rs('mosquitto-aws'); explicit.spec.trigger.schedule = 'CRON_TZ=UTC 0 5 * * *';
  ok(N.volsyncFresh(explicit, T('2026-11-10T00:55:00Z'), D).pass, '755: explicit schedule zone overrides the lane zone when the anchor matches');
  explicit.spec.trigger.schedule = 'CRON_TZ=No/SuchZone 0 5 * * *';
  ok(N.volsyncFresh(explicit, T('2026-11-10T06:45:00Z'), D, window).blocker.startsWith('unreadable:'), '755: unreadable zone blocks');
  const mismatch = rs('mosquitto-aws'); mismatch.spec.trigger.schedule = '0 1 * * *';
  ok(N.volsyncFresh(mismatch, T('2026-11-10T06:45:00Z'), D, window).blocker.startsWith('unreadable:'), '755: status that does not corroborate the schedule zone blocks');
  const shortWindow = N.backupWindow(T('2026-11-10T06:45:00Z'), { ...rules.night, merge_window_local: { first: '01:30', last: '01:59' } });
  ok(N.cnpgFresh('frontend/openproject-db', sb, b, T('2026-11-10T06:45:00Z'), D, shortWindow).pass, '755: a run after the configured end is not pulled into tonight');
  const dst = N.backupCron('0 1 * * *', false, 'America/New_York');
  ok(dst.latest(T('2026-11-01T04:00:00Z'), T('2026-11-01T06:30:00Z')) === T('2026-11-01T06:00:00Z'), '755: repeated DST hour uses the later actual run, not a 24h period');
  const hourly = rs('mosquitto-aws'); hourly.spec.trigger.schedule = '0 * * * *'; hourly.status.nextSyncTime = '2026-11-10T07:00:00Z';
  const later = N.volsyncFresh(hourly, T('2026-11-10T06:45:00Z'), D, window);
  ok(later.due === '2026-11-10T09:00:00.000Z' && !later.pass, '755: every run through window end must complete, including the last hourly run');

  // Fix round F2: one anchor can corroborate two different controller zones.
  const ambiguousSchedule = { metadata: { namespace: 'test', name: 'ambiguous-zone' }, spec: { cluster: { name: 'db' }, schedule: '0 0 0,5,7 * * *' }, status: { lastScheduleTime: '2026-11-10T05:00:00Z' } };
  const ambiguousBackup = { metadata: { namespace: 'test', name: 'backup', creationTimestamp: '2026-11-10T05:00:00Z', labels: { 'cnpg.io/scheduled-backup': 'ambiguous-zone' } }, spec: { cluster: { name: 'db' } }, status: { phase: 'completed' } };
  const ambiguous = N.cnpgFresh('test/db', [ambiguousSchedule], [ambiguousBackup], T('2026-11-10T06:45:00Z'), D, window);
  ok(!ambiguous.pass && ambiguous.sources[0].due === '2026-11-10T07:00:00.000Z' && /backup-due-in-window: test\/ambiguous-zone runs at 07:00:00 UTC/.test(ambiguous.blocker) && /time zone not certain:.*America\/New_York.*UTC/.test(ambiguous.blocker), '755 F2: the review reproducer waits for 07:00 UTC across both corroborated zones', JSON.stringify(ambiguous));
  const utcSchedule = structuredClone(ambiguousSchedule); utcSchedule.spec.schedule = '0 0 2 * * *'; utcSchedule.status.lastScheduleTime = '2026-11-10T02:00:00Z';
  const utcBackup = structuredClone(ambiguousBackup); utcBackup.metadata.creationTimestamp = utcSchedule.status.lastScheduleTime;
  ok(N.cnpgFresh('test/db', [utcSchedule], [utcBackup], T('2026-11-10T06:45:00Z'), D, window).pass, '755 F2: a UTC-only anchor rules out the lane zone instead of making the schedule unreadable');
  const pastSchedule = structuredClone(ambiguousSchedule); pastSchedule.spec.schedule = '0 0 0,5,6 * * *';
  const pastDue = N.cnpgFresh('test/db', [pastSchedule], [ambiguousBackup], T('2026-11-10T06:45:00Z'), D);
  ok(!pastDue.pass && pastDue.sources[0].due === '2026-11-10T06:00:00.000Z' && /time zone not certain/.test(pastDue.blocker), '755 F2: without a window the completed backup must cover the latest due time across candidates', JSON.stringify(pastDue));
  const ambiguousRs = rs('mosquitto-aws'); ambiguousRs.spec.trigger.schedule = '0 0,5,7 * * *'; ambiguousRs.status.nextSyncTime = '2026-11-10T05:00:00Z'; ambiguousRs.status.lastSyncTime = '2026-11-10T05:00:51Z';
  const ambiguousSync = N.volsyncFresh(ambiguousRs, T('2026-11-10T06:45:00Z'), D, window);
  ok(!ambiguousSync.pass && ambiguousSync.due === '2026-11-10T07:00:00.000Z' && /time zone not certain/.test(ambiguousSync.blocker), '755 F2: bare VolSync schedules also retain every corroborated zone', JSON.stringify(ambiguousSync));
  // Compatibility controls: all five live forms remain anchored to New York.
  for (const [source, now, expectedDue, pass] of [
    [rs('mosquitto-aws'), '2026-11-10T06:45:00Z', '2026-11-10T05:00:00.000Z', false],
    [rs('openproject-assets-aws'), '2026-11-10T06:45:00Z', '2026-11-10T07:30:00.000Z', false],
    [rs('plex-aws'), '2026-11-08T07:00:00Z', '2026-11-08T05:00:00.000Z', true],
  ]) {
    const result = N.volsyncFresh(source, T(now), D, N.backupWindow(T(now), rules.night));
    ok(result.pass === pass && result.due === expectedDue && !/time zone not certain/.test(result.blocker || ''), `755 F2 control: live VolSync ${source.spec.trigger.schedule} keeps its reviewed result`, JSON.stringify(result));
  }
  for (const [cluster, now, due, pass] of [['database/postgres16', '2026-11-09T07:00:00Z', '2026-11-09T05:00:00.000Z', true], ['frontend/openproject-db', '2026-11-10T06:45:00Z', '2026-11-10T07:00:00.000Z', false]]) {
    const result = N.cnpgFresh(cluster, sb, b, T(now), D, N.backupWindow(T(now), rules.night));
    ok(result.pass === pass && result.sources[0].due === due && !/time zone not certain/.test(result.blocker || ''), `755 F2 control: live CNPG ${result.name} keeps its reviewed result`, JSON.stringify(result));
  }
  for (const prefix of ['TZ', 'CRON_TZ']) {
    const pinnedZone = structuredClone(ambiguousRs); pinnedZone.spec.trigger.schedule = `${prefix}=America/New_York 0 0,5,7 * * *`;
    ok(N.volsyncFresh(pinnedZone, T('2026-11-10T06:45:00Z'), D, window).pass, `755 F2 control: explicit ${prefix} keeps its own zone despite a corroborating UTC anchor`);
  }

  // Isolate max age from scheduled-run coverage: a stale controller timestamp
  // still names a real scheduled run, already covered by a successful backup.
  const agedRs = rs('plex-aws'); agedRs.status.nextSyncTime = '2026-11-08T05:00:00Z'; agedRs.status.lastSyncTime = '2026-11-08T05:00:51Z'; agedRs.status.latestMoverStatus.result = 'Successful';
  const agedSync = N.volsyncFresh(agedRs, T('2026-11-10T06:45:00Z'), D);
  ok(!agedSync.pass && /older than 24h/.test(agedSync.why), '755 mutation: VolSync coverage of an old run cannot bypass the independent 24h age cap', JSON.stringify(agedSync));
  const agedSchedule = structuredClone(sb.find(s => s.metadata.name === 'openproject-db'));
  agedSchedule.spec.schedule = '0 0 2 * * 0'; agedSchedule.status.lastScheduleTime = '2026-11-08T07:00:00Z';
  const agedBackup = structuredClone(dbDone); agedBackup.metadata.creationTimestamp = '2026-11-08T07:00:00Z';
  const agedPg = N.cnpgFresh('frontend/openproject-db', [agedSchedule], [agedBackup], T('2026-11-10T06:45:00Z'), D);
  ok(!agedPg.pass && /older than 24h/.test(agedPg.why), '755 mutation: CNPG coverage of an old run cannot bypass the independent 24h age cap', JSON.stringify(agedPg));

  // Advisory review: VolSync uses robfig v3; CNPG still uses v1.2.0.
  ok(N.backupCron('TZ=UTC 0 0 2 * * *', true, 'America/New_York') === null, '755 review: CNPG v1 has no per-expression zone prefix and fails closed');
  const v3day = N.backupCron('0 2 */2 * 1', false, 'America/New_York');
  const v1day = N.backupCron('0 0 2 */2 * 1', true, 'America/New_York');
  ok(v3day.matches(T('2026-11-11T07:00:00Z')) && !v1day.matches(T('2026-11-11T07:00:00Z')), '755 review: stepped DOM uses OR for VolSync v3, AND for CNPG v1 when paired with DOW');
  const v3week = N.backupCron('0 2 10 * */2', false, 'America/New_York');
  const v1week = N.backupCron('0 0 2 10 * */2', true, 'America/New_York');
  ok(v3week.matches(T('2026-11-12T07:00:00Z')) && !v1week.matches(T('2026-11-12T07:00:00Z')), "755 review: stepped DOW uses each controller's star-bit rule");
  ok(N.backupCron('0 2 ? * 1', false, 'America/New_York').matches(T('2026-11-09T07:00:00Z')) && !N.backupCron('0 2 ? * 1', false, 'America/New_York').matches(T('2026-11-10T07:00:00Z')), '755 review: question mark is a wildcard with the AND day rule');
  ok(!N.backupCron('0 2 1,*/1 * 1', false, 'America/New_York').matches(T('2026-11-10T07:00:00Z')), '755 review: a wildcard later in a comma list still sets the star bit');
  ok(N.backupCron('0 2 * * 7', false, 'America/New_York') === null, '755 review: robfig weekday 7 is out of range and unreadable');

  const ready = (o, v) => ({ ...o, status: { conditions: [{ type: 'Ready', status: v ? 'True' : 'False' }] } });
  const ks = (ns, name, tns, path, dependsOn = [], v = true) => ready({ metadata: { namespace: ns, name }, spec: { targetNamespace: tns, path, dependsOn } }, v);
  const K = { items: [
    ks('database', 'mosquitto', 'database', './kubernetes/main/apps/database/mosquitto/app', [{ name: 'volsync', namespace: 'volsync-system' }]),
    ks('volsync-system', 'volsync', 'volsync-system', './kubernetes/main/apps/volsync-system/volsync/app'),
    ks('dev-env-system', 'dev-env-h7-metadata-audit', 'dev-env-system', './kubernetes/main/apps/dev-env-system/h7-metadata-audit/app', [], false),
  ] };
  const HR = { items: [ready({ metadata: { namespace: 'database', name: 'mosquitto' }, spec: {} }, true)] };
  const mine = N.kustomizationsFor('kubernetes/main/apps/database/mosquitto', K);
  ok(N.fluxScope(mine, K, HR).blocking.length === 0, 'baseline: an unrelated NotReady Kustomization (H7 audit) does not block');
  const K2 = structuredClone(K); K2.items[1].status.conditions[0].status = 'False';
  ok(N.fluxScope(mine, K2, HR).blocking.includes('Kustomization volsync-system/volsync'), 'baseline: a NotReady Kustomization in the dependsOn chain blocks');
  const HR2 = structuredClone(HR); HR2.items[0].status.conditions[0].status = 'False';
  ok(N.fluxScope(mine, K, HR2).blocking.includes('HelmRelease database/mosquitto'), 'baseline: a NotReady HelmRelease in the target namespace blocks');
  const K3 = structuredClone(K); K3.items.push(ks('database', 'other', 'database', './kubernetes/main/apps/database/other/app', [], false));
  ok(N.fluxScope(mine, K3, HR).blocking.includes('Kustomization database/other'), 'baseline: a NotReady Kustomization targeting the same namespace blocks');
  const K4 = structuredClone(K); K4.items[0].status.conditions[0].status = 'False';
  ok(N.fluxScope(mine, K4, HR).blocking.includes('Kustomization database/mosquitto'), 'baseline: the target itself NotReady blocks');

  const flux = (ks, ns = 'database') => ({ 'kustomize.toolkit.fluxcd.io/name': ks, 'kustomize.toolkit.fluxcd.io/namespace': ns });
  const pod = (name, labels, claim) => ({ metadata: { namespace: 'database', name, labels }, spec: { volumes: claim ? [{ name: 'data', persistentVolumeClaim: { claimName: claim } }] : [{ name: 'tmp', emptyDir: {} }] } });
  const HRo = { items: [{ metadata: { namespace: 'database', name: 'mosquitto', labels: flux('mosquitto') } }] };
  const rsOther = { items: [{ metadata: { namespace: 'database', name: 'mqtt-backup', labels: flux('something-else') } }] };
  const rsLabelled = { items: [{ metadata: { namespace: 'database', name: 'mqtt-backup', labels: flux('mosquitto') } }] };
  const pods = { items: [pod('mosquitto-0', { 'app.kubernetes.io/instance': 'mosquitto' }, 'data-mosquitto-0')] };
  const e1 = N.stateEvidence(mine[0], HRo, rsOther, pods, { items: [] });
  ok(e1.sources.length === 0 && e1.evidence.some(x => /mounts data-mosquitto-0/.test(x)), 'state: a PVC-mounting app whose ReplicationSource is not applied by its Kustomization has state and no source', JSON.stringify(e1));
  const e2 = N.stateEvidence(mine[0], HRo, rsLabelled, pods, { items: [] });
  ok(e2.sources.length === 1, 'state: a ReplicationSource under another name is matched by the Flux label');
  const leaf = ks('kube-system', 'node-out-of-service', 'kube-system', './kubernetes/main/apps/kube-system/node-out-of-service/app');
  const e3 = N.stateEvidence(leaf, { items: [] }, { items: [] }, { items: [] }, { items: [{ metadata: { namespace: 'kube-system', name: 'node-out-of-service', labels: flux('node-out-of-service', 'kube-system') }, spec: { jobTemplate: { spec: { template: { spec: { volumes: [] } } } } } }] });
  ok(e3.evidence.length === 0 && e3.sources.length === 0, 'state: a leaf with no PVC, no volsync and no source is stateless');
  const cj = { items: [{ metadata: { namespace: 'kube-system', name: 'x', labels: flux('node-out-of-service', 'kube-system') }, spec: { jobTemplate: { spec: { template: { spec: { volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'scratch' } }] } } } } } }] };
  ok(N.stateEvidence(leaf, { items: [] }, { items: [] }, { items: [] }, cj).evidence.some(x => /cronjob x mounts scratch/.test(x)), 'state: a CronJob of the app mounting a PVC is state');
  for (const kind of ['Deployment', 'StatefulSet']) {
    const o = structuredClone(controllers755[kind]); o.metadata.namespace = 'kube-system'; o.metadata.labels = { 'app.kubernetes.io/name': 'node-out-of-service' };
    o.spec.replicas = 0; o.spec.template.spec.volumes = [{ name: 'data', persistentVolumeClaim: { claimName: 'kept' } }];
    const ev = N.stateEvidence(leaf, { items: [] }, { items: [] }, { items: [] }, { items: [] }, { [M.CONTROLLERS[kind]]: { items: [o] } }, { items: [] });
    ok(ev.evidence.some(x => x.includes(`${kind} target mounts kept`)), `755 state: zero ${kind} belonging by app label still has state`);
  }
  const customHr = { items: [{ metadata: { namespace: 'kube-system', name: 'hr', labels: flux('node-out-of-service', 'kube-system') }, spec: { releaseName: 'custom-release' } }] };
  const claim = { metadata: { namespace: 'kube-system', name: 'kept', labels: { 'app.kubernetes.io/instance': 'custom-release' } } };
  ok(N.stateEvidence(leaf, customHr, { items: [] }, { items: [] }, { items: [] }, {}, { items: [claim] }).evidence.includes('PVC kept'), '755 state: an owned custom Helm release PVC is state');

  ok(N.inWindow(T('2026-11-10T06:30:00Z'), 'America/New_York', '01:30', '04:45').open === true, 'window open at 01:30 New York');
  ok(N.inWindow(T('2026-11-10T09:46:00Z'), 'America/New_York', '01:30', '04:45').open === false, 'window shut at 04:46 New York');
}

// ── 3b. R5 (OP550): critical alerts scoped to the target's workloads ──────────────
// The five critical alerts firing at 2026-11-10T06:30Z and the objects they name, read
// back live (fixtures/lane-gates-20261110.json). On that night the namespace rule held
// #4477 (plex-hw-canary) back all night on recyclarr's failed Job, and would have held
// #4710 (kube-prometheus-stack) back on a Proxmox VM's onboot flag.
{
  const AS = rules.alert_scope;
  const K = { items: gx.kustomizations }, HR = { items: gx.helmreleases };
  const facts = (over = {}) => ns => ({ pods: { items: [] }, cronjobs: { items: [] }, jobs: { items: [] }, ...(gx.namespaces[ns] ? Object.fromEntries(Object.entries(gx.namespaces[ns]).map(([k, v]) => [k, { items: v }])) : {}), ...(over[ns] || {}) });
  const target = t => { const mine = N.kustomizationsFor(t, K); return N.fluxScope(mine, K, HR); };
  const gate = (alerts, t, cw = [], f = facts()) => N.alertGate(alerts, target(t), cw, f, K, HR, AS);
  const A = gx.alerts_20261110T0630Z;
  const media = A.find(a => a.alertname === 'MediaAutomationJobFailed'), pve = A.find(a => a.alertname === 'PVEVMNotOnboot');

  // #4477: kubernetes/main/apps/kube-system/node-out-of-service and media/plex-hw-canary
  const s77 = N.fluxScope([...N.kustomizationsFor('kubernetes/main/apps/kube-system/node-out-of-service', K), ...N.kustomizationsFor('kubernetes/main/apps/media/plex-hw-canary', K)], K, HR);
  const g77 = N.alertGate(A, s77, [], facts(), K, HR, AS);
  ok(g77.blockers.length === 0, "#4477 is not blocked by recyclarr's MediaAutomationJobFailed (2026-11-10T06:30Z alerts)", g77.blockers.join(' | '));
  ok(g77.unrelated.some(u => /MediaAutomationJobFailed \(job_name=recyclarr-29903670\) belongs to media\/recyclarr/.test(u)), 'the recyclarr alert is traced through its Job and HelmRelease to media/recyclarr', JSON.stringify(g77.unrelated));
  ok(g77.cluster.filter(c => /DevEnvRescueFailed/.test(c)).length === 2, 'the two DevEnvRescueFailed alerts (no namespace) are listed, not blocking, for a leaf target', JSON.stringify(g77.cluster));
  // #4710: kube-prometheus-stack in observability
  const g10 = gate(A, 'kubernetes/main/apps/observability/kube-prometheus-stack');
  ok(g10.blockers.length === 0, '#4710 (kube-prometheus-stack) is not blocked by PVEVMNotOnboot', g10.blockers.join(' | '));
  ok(g10.unrelated.some(u => /PVEVMNotOnboot \(pod=prometheus-pve-exporter-[^)]+\) belongs to observability\/prometheus-pve-exporter/.test(u)), 'PVEVMNotOnboot is traced to the exporter that raised it', JSON.stringify(g10.unrelated));
  // the alert's own app is still blocked by it
  ok(gate([pve], 'kubernetes/main/apps/observability/prometheus-pve-exporter').blockers.some(b => /PVEVMNotOnboot .* belongs to observability\/prometheus-pve-exporter, the target/.test(b)), "an alert blocks the app it belongs to (the exporter's own update)");
  ok(gate([media], 'kubernetes/main/apps/media/recyclarr').blockers.length === 1, "recyclarr's failed Job blocks recyclarr's own update");
  // fail closed: every case the lane cannot tell
  const noJob = { ...media, job_name: 'gone-42' };
  ok(gate([noJob], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /job_name=gone-42\) cannot be traced/.test(b)), 'fail closed: a job_name with no Job, pod or CronJob blocks');
  ok(gate([media], 'kubernetes/main/apps/media/plex-hw-canary', [], facts({ media: { jobs: null } })).blockers.some(b => /cannot be traced/.test(b)), 'fail closed: Jobs unreadable -> the job_name alert blocks');
  const gcJob = { ...media, job_name: 'recyclarr-29999999' };
  ok(gate([gcJob], 'kubernetes/main/apps/media/plex-hw-canary').blockers.length === 0, 'a Job already removed by its history limit is traced through its CronJob name');
  ok(gate([{ alertname: 'X', namespace: 'media', severity: 'critical' }], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /X names no workload \(namespace fallback\)/.test(b)), 'fail closed: an alert naming no workload blocks every target in its namespace');
  const own = { alertname: 'Y', namespace: 'media', cronjob: 'plex-hw-canary', job: 'kube-state-metrics', pod: 'kube-state-metrics-6dd4fbf594-cwtvg' };
  ok(gate([own], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /belongs to media\/plex-hw-canary, the target/.test(b)), "an alert on the target's own CronJob blocks it");
  ok(gate([{ alertname: 'Z', namespace: 'media', pod: 'nope-0' }], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /pod=nope-0\) cannot be traced/.test(b)), 'fail closed: a pod that is not there blocks');
  const ksm = { alertname: 'KsmOnly', namespace: 'observability', job: 'kube-state-metrics', pod: 'kube-state-metrics-6dd4fbf594-cwtvg' };
  ok(gate([ksm], 'kubernetes/main/apps/observability/prometheus-pve-exporter').blockers.some(b => /KsmOnly names no workload/.test(b)), "fail closed: kube-state-metrics' own pod label is the scraper, not a workload (namespace fallback)");
  ok(gate([{ ...ksm, persistentvolumeclaim: 'storage-loki-0' }], 'kubernetes/main/apps/observability/prometheus-pve-exporter').blockers.some(b => /persistentvolumeclaim=storage-loki-0\) cannot be traced/.test(b)), 'fail closed: a claim no running pod mounts blocks');
  ok(gate([{ alertname: 'D', namespace: 'observability', deployment: 'prometheus-pve-exporter' }], 'kubernetes/main/apps/observability/kube-prometheus-stack').unrelated.some(u => /deployment=prometheus-pve-exporter\) belongs to observability\/prometheus-pve-exporter/.test(u)), 'a deployment label is resolved through its ReplicaSet-owned pods');
  // Flux alerts carry exported_namespace and the object, not namespace
  const fx1 = { alertname: 'FluxReconciliationFailure', customresource_kind: 'Kustomization', exported_namespace: 'media', name: 'plex-hw-canary' };
  ok(gate([fx1], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /Kustomization media\/plex-hw-canary\) belongs to media\/plex-hw-canary/.test(b)), "a Flux failure of the target's own Kustomization blocks it");
  ok(gate([{ ...fx1, name: 'recyclarr' }], 'kubernetes/main/apps/media/plex-hw-canary').blockers.length === 0, "a Flux failure of another Kustomization in the namespace does not");
  ok(gate([{ ...fx1, customresource_kind: 'OCIRepository', name: 'app-template' }], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /names no workload/.test(b)), 'fail closed: a failing Flux source in the namespace blocks every target there');
  ok(gate([{ ...fx1, name: 'no-such-ks' }], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /cannot be traced/.test(b)), 'fail closed: a Flux alert for a Kustomization the tick cannot see blocks');
  // a dependency's alert blocks; the 06:30Z H7 Flux alert reaches no target outside dev-env-system
  const Kd = { items: gx.kustomizations.map(k => k.metadata.name === 'plex-hw-canary' ? { ...k, spec: { ...k.spec, dependsOn: [{ name: 'recyclarr', namespace: 'media' }] } } : k) };
  const sd = N.fluxScope(N.kustomizationsFor('kubernetes/main/apps/media/plex-hw-canary', Kd), Kd, HR);
  ok(N.alertGate([media], sd, [], facts(), Kd, HR, AS).blockers.some(b => /media\/recyclarr, the target or its dependsOn chain/.test(b)), "an alert in the target's dependsOn chain blocks");
  // a dependency in another namespace (plex-hw-canary dependsOn external-secrets/external-secrets-stores, live)
  const s77d = target('kubernetes/main/apps/media/plex-hw-canary');
  ok(s77d.chain.includes('external-secrets/external-secrets-stores') && !s77d.namespaces.includes('external-secrets'), 'fixture: plex-hw-canary depends on a Kustomization in another namespace');
  const fxDep = { alertname: 'FluxReconciliationFailure', customresource_kind: 'Kustomization', exported_namespace: 'external-secrets', name: 'external-secrets-stores' };
  ok(gate([fxDep], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /critical alert firing in external-secrets: FluxReconciliationFailure \(Kustomization external-secrets\/external-secrets-stores\) belongs to external-secrets\/external-secrets-stores, in the target's dependsOn chain/.test(b)), "an alert on a dependency in another namespace blocks (review finding on PR 4825)");
  ok(gate([{ ...fxDep, name: 'external-secrets' }], 'kubernetes/main/apps/media/plex-hw-canary').blockers.some(b => /Kustomization external-secrets\/external-secrets\) belongs to external-secrets\/external-secrets, in the target's dependsOn chain/.test(b)), 'a Flux alert on a chain Kustomization blocks even when the tick lists no such object');
  const depOther = gate([{ alertname: 'W', namespace: 'external-secrets' }, { ...fxDep, name: 'not-in-the-chain' }], 'kubernetes/main/apps/media/plex-hw-canary');
  const depJob = { alertname: 'V', namespace: 'external-secrets', job_name: 'stores-sync-29900000' };
  ok(gate([depJob], 'kubernetes/main/apps/media/plex-hw-canary', [], facts({ 'external-secrets': { jobs: null } })).blockers.some(b => /unreadable: pods, Jobs or CronJobs in external-secrets \(a dependency's namespace\), so V \(job_name=stores-sync-29900000\) cannot be traced/.test(b)), "fail closed: a dependency's namespace that cannot be read blocks an alert naming a workload there (second review finding on PR 4825)");
  ok(gate([depJob], 'kubernetes/main/apps/media/plex-hw-canary').blockers.length === 0, "with that namespace readable, the same untraceable alert is listed, not blocking");
  ok(depOther.blockers.length === 0 && depOther.unrelated.length === 2 && depOther.unrelated.every(u => /a dependency's namespace/.test(u)), "in a dependency's namespace, an alert outside the chain or naming no workload is listed, not blocking (no namespace fallback there)", JSON.stringify(depOther));
  // R5 decision: an alert with no namespace label blocks a cluster-wide target only
  const g07 = gate(A, 'kubernetes/main/apps/storage/ceph-csi/gasha01-rbd', ['csi']);
  ok(g07.blockers.filter(b => /DevEnvRescueFailed has no namespace label and the target is cluster-wide \(csi\)/.test(b)).length === 2 && !g07.blockers.some(b => /FluxReconciliationFailure/.test(b)), 'cluster-wide target (ceph-csi): each alert with no namespace label blocks; the H7 Flux alert (exported_namespace dev-env-system) does not', g07.blockers.join(' | '));
}

// ── OP1544: the evidence line of each tick (pure) ───────────────────────────
{
  const leak = /ghs_|github_pat_|eyJhbGci|bearer|authorization|https?:|10\.96\.0\.10|192\.168\.|svc\.cluster|fe80:|cookie/i;
  const hostile = {
    mode: 'dryrun', at: '2026-11-02T07:00:00.000Z', window: { local: '02:00', open: true, tz: 'America/New_York' },
    would_merge: null, would_merge_broad: { pr: 4662, head: 'a'.repeat(40) },
    why_none: 'read failed: Authorization: Bearer ghs_abcdefghijklmnopqrstuvwxyz0123 at https://api.github.com/repos/x from 10.96.0.10:53 via kube-prometheus-stack-prometheus.observability.svc.cluster.local:9090 and fe80:0:0:0:1:2:3:4',
    merge_step: { pr: 4662, verdict: 'refused', chosen: false, merge_call: 'not reached (dry-run)' },
    owed_work: { paused: false, control: 'open', outstanding: [], revert: null }, activity: null,
    pilot: { blockers: [`token github_pat_${'A'.repeat(30)} and cookie: s=1 at 192.168.1.20 ${'x'.repeat(400)}`] },
    verify: { candidates: 2, evaluated: [1, 2], verdicts: { verified: [1], failed: [], 'not-yet': [2], 'cannot-tell': [], replaced: [3] }, needs_person: [] },
    history: { write: 'not-needed', written: false, events: 0 },
    github_writes: 3, github_writes_by_kind: { records: 2, retries: 1, mirrors: 0, rollback: 0 }, counts: { 'LANE-A': 1, BLOCKED: 2 },
  };
  const line = N.tickEvidence(hostile, { state: 'written', exit: 0 });
  let j = null; try { j = JSON.parse(line); } catch {}
  ok(j?.schema === N.TICK_SCHEMA && !line.includes('\n') && j.mode === 'dryrun' && j.window?.open === true && j.would_merge === null && j.would_merge_broad === 4662 &&
    j.merge_step?.verdict === 'refused' && j.merge_step.pr === 4662 && j.owed_work?.outstanding === 0 && j.verifier?.verified === 1 && j.verifier.not_yet === 1 && j.verifier.replaced === 1 &&
    j.history?.write === 'not-needed' && j.github_writes === 3 && j.state === 'written' && j.exit === 0 && j.counts?.BLOCKED === 2,
  'OP1544: the evidence line is one JSON object with mode, window, would-merge, merge step, owed work, verifier counts, history and writes', line);
  ok(!leak.test(line) && /\[redacted\]/.test(line) && /\[url\]/.test(line) && /\[address\]/.test(line), 'OP1544: the evidence line carries no token, header, URL or address', line);
  ok(typeof j?.pilot_first_blocker === 'string' && typeof j.why_none === 'string' && [...j.pilot_first_blocker].length <= 160 && [...j.why_none].length <= 160, 'OP1544: each string in the line is cut to 160 characters');
  const refused = JSON.parse(N.tickEvidence({ mode: 'live', merge_step: { pr: 7, verdict: 'refused', pr_refusals: ['merge state BLOCKED', 'second'], lane_refusals: ['F4 a Job that can merge is running', 'second'] } })).merge_step;
  ok(refused.pr_refusal === 'merge state BLOCKED' && refused.lane_refusal === 'F4 a Job that can merge is running' && j.merge_step.pr_refusal === null && j.merge_step.lane_refusal === null, 'OP1544: a merge step that refuses gives its first reason of each kind in the line', JSON.stringify(refused));
  const unknown = JSON.parse(N.tickEvidence({ mode: 'dryrun', verify: { verdicts: {} }, pilot_shadow_lane: { error: 'x' } }));
  ok(['evaluated', 'verified', 'failed', 'not_yet', 'cannot_tell', 'replaced', 'needs_person', 'candidates'].every(k => unknown.verifier[k] === null) && unknown.owed_work.outstanding === null && unknown.pilot_shadow.checked === null && unknown.pilot_shadow.unchecked === null && unknown.github_writes === null,
    'OP1544: a count the tick does not have reads null, never 0', JSON.stringify(unknown));
  ok(JSON.stringify(j.github_writes_by_kind) === '{"records":2,"retries":1,"mirrors":0,"rollback":0}' &&
    Object.values(j.github_writes_by_kind).reduce((a, b) => a + b, 0) === j.github_writes, 'OP1544: the writes by kind add up to the total');
  ok(JSON.stringify(N.githubWritesByKind({ records: -1, retries: 1.5, mirrors: '2', rollback: 3, merge: 9 })) === '{"records":0,"retries":0,"mirrors":0,"rollback":3}',
    'OP1544: githubWritesByKind keeps the four kinds and counts only non-negative integers');
  const big = { ...hostile, why_none: 'y'.repeat(20000), counts: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`kind-${i}-${'z'.repeat(60)}`, i])),
    pilot_shadow: Array.from({ length: 500 }, (_, i) => ({ pr: i + 1, head: 'b'.repeat(40), qualifies: true, first_blocker: null })),
    pilot_shadow_lane: { tick: ['w'.repeat(5000)], not_checked: ['n'.repeat(5000)], error: 'e'.repeat(5000) }, error: 'q'.repeat(9000) };
  // the longest line, by what fills every string of it: 160 characters are not 160 bytes
  const full = c => {
    const t = `${c.repeat(60)} `.repeat(300), n = Array.from({ length: 50 }, (_, i) => 1e6 + i);
    return { ...big, mode: t, at: t, window: { local: t, open: true }, why_none: t, error: t, would_merge: { pr: 1e6 }, merge_step: { pr: 1e6, verdict: t, chosen: false, merge_call: t, why: t, pr_refusals: [t, t], lane_refusals: [t, t] },
      owed_work: { paused: false, control: t, outstanding: n, revert: { outcome: t } }, activity: { action: t, pr: 1e6 }, pilot: { blockers: [t] }, history: { write: t, written: true, events: 1e6 },
      pilot_shadow: big.pilot_shadow, pilot_shadow_lane: { tick: [t], not_checked: [t], unchecked: n, omitted: 9, error: t }, counts: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`${i}${t}`, 1e6])) };
  };
  const bytes = c => Buffer.byteLength(N.tickEvidence(full(c), { state: c.repeat(999), exit: 2 }));
  const sizes = { plain: bytes('y'), quotes: bytes('"'), accents: bytes('\u00e9'), emoji: bytes('\u{1f642}'), 'half of an emoji': bytes('\ud83d'), 'control characters': bytes('\u0001x') };
  ok(sizes.plain <= 4096 && Object.values(sizes).every(n => n > 1000 && n <= 12 * 1024), 'OP1544: the longest line is under 4 KiB of plain text and under 12 KiB whatever the text is', JSON.stringify(sizes));
  ok(JSON.parse(N.tickEvidence(big)).pilot_shadow?.qualifying.length === 10 && JSON.parse(N.tickEvidence(big)).pilot_shadow.checked === 500, 'OP1544: the shadow part of the line lists at most 10 qualifying PRs');
  const evil = { get mode() { throw new Error(`boom ghs_${'a'.repeat(30)}`); } };
  let thrown = false, e = null;
  try { e = JSON.parse(N.tickEvidence(evil, { exit: 2 })); } catch { thrown = true; }
  ok(!thrown && e?.schema === N.TICK_SCHEMA && /could not be built/.test(e.error) && !/ghs_/.test(e.error) && e.exit === 2, 'OP1544: a summary that throws still gives a parsable line, and building it never throws', JSON.stringify(e));
  ok(JSON.parse(N.tickEvidence(null)).schema === N.TICK_SCHEMA && JSON.parse(N.tickEvidence(undefined, {})).github_writes === null, 'OP1544: an empty summary still gives a parsable line');
  ok(N.scrubEvidence('sha 0123456789abcdef0123456789abcdef01234567 at 2026-11-02T07:00:00Z, #4477 kubernetes/main/apps/media/plex/app') === 'sha 0123456789abcdef0123456789abcdef01234567 at 2026-11-02T07:00:00Z, #4477 kubernetes/main/apps/media/plex/app',
    'OP1544: the scrub keeps SHAs, times, PR numbers and repository paths');
  // the four shapes the review found, each built from fake pieces: the value goes, the words around it stay
  const fake = ['fake', 'value', 'not', 'real'].join('-'), fake64 = Buffer.from(fake).toString('base64');
  for (const [name, text, want] of [
    ['an x-api-key header', `before x-api-key: ${fake} after`, 'before [redacted] after'],
    ['a password pair', `before password=${fake} after`, 'before [redacted] after'],
    ['a quoted password pair', `before "password": "${fake} ${fake}" after`, 'before "[redacted] after'],
    ['basic credentials', `before Basic ${fake64} after`, 'before [redacted] after'],
    ['an address without a scheme that carries access_token', `before api.example.test:8443/v1?x=1&access_token=${fake}&y=2 after`, 'before [url] after'],
  ]) {
    const got = N.scrubEvidence(text);
    ok(got === want && !got.includes(fake) && !got.includes(fake64), `OP1544: the scrub removes ${name}`, got);
    ok(!N.tickEvidence({ mode: 'dryrun', why_none: text, pilot: { blockers: [text] } }).match(new RegExp(`${fake}|${fake64}`)), `OP1544: so the evidence line does not carry ${name}`);
  }
  // the shapes the second review found, from the same fake value
  const esc = v => JSON.stringify(JSON.stringify(v)).slice(1, -1); // JSON inside a JSON string
  for (const [name, text, want] of [
    ['an Authorization member in JSON', `before {"Authorization":"token ${fake}"} after`, null],
    ['a hyphenated name that starts with onepassword', `before onepassword-connect-token: ${fake} after`, 'before [redacted] after'],
    ['a password in escaped JSON', `before ${esc({ password: `${fake} ${fake}` })} after`, null],
    ['a password in twice escaped JSON', `before ${esc(esc({ password: fake }))} after`, null],
    ['a quoted value whose end was cut off', `before "password": "${fake} ${fake}`, 'before "[redacted]'],
    ['user:password@host without a scheme', `before deploy:${fake}@db.example.test after`, 'before [redacted] after'],
    ['an AWS signature in a query', `before bucket.example.test/x?X-Amz-Date=1&X-Amz-Signature=${fake} after`, 'before [url] after'],
    ['an AWS signature alone', `before X-Amz-Signature=${fake} after`, 'before [redacted] after'],
    ['a short IPv6 address', 'before fe80::1 and ::1 and [fd00:10::a:b]:443 after', 'before [address] and [address] and [[address]]:443 after'],
  ]) {
    const got = N.scrubEvidence(text);
    ok((want === null || got === want) && got.startsWith('before ') && got.endsWith(want === null ? ' after' : want.slice(-5)) && !got.includes(fake) && !/fe80|fd00/.test(got), `OP1544: the scrub removes ${name}`, got);
  }
  for (const [name, text] of [['one long word', 'y'.repeat(2e5)], ['a long run of name characters', 'token.'.repeat(4e4)], ['a long run of colons', 'ab:'.repeat(7e4)], ['long prose', 'word '.repeat(4e4)]]) {
    const t0 = performance.now(), got = N.scrubEvidence(text), ms = performance.now() - t0;
    ok(got.length <= 160 && got.endsWith('...') && ms < 1000, `OP1544: ${name} (200 KB) is cut before it is scrubbed, so it costs no time`, `${ms} ms ${got.slice(0, 40)}`);
  }
  for (const at of [600, 630, 639, 640]) ok(!N.scrubEvidence(`${'a '.repeat(at / 2)}ghs_${'b'.repeat(36)} ${'c '.repeat(300)}`, 2000).includes('ghs_'), `OP1544: a token that the first cut goes through at ${at} is dropped, not left as a piece`);
  // OP1558: the shape GitHub gives App tokens since 2026: ghs_<app id>_<JSON web token>. All parts fake.
  {
    const [header, claims, signature] = [`eyJ${'FAKEHEAD'.repeat(4)}`, `eyJ${'FAKE_BODY-'.repeat(20)}`, 'FAKE-SIG_'.repeat(8)], token = `ghs_1234567_${header}.${claims}.${signature}`;
    for (const [name, text] of [['whole', token], ['cut in its claims', token.slice(0, 80)], ['cut before its first dot', token.slice(0, 30)]]) {
      const got = N.scrubEvidence(`before ${text} after`);
      ok(got === 'before [redacted] after', `OP1558: the scrub removes a GitHub App token of the 2026 shape, ${name}`, got);
      ok(!/ghs_|eyJ|FAKE/.test(N.tickEvidence({ mode: 'dryrun', why_none: `x ${text}`, pilot: { blockers: [text] } })), `OP1558: so the evidence line carries no part of it, ${name}`);
    }
    for (const at of [500, 600, 630, 639, 640]) ok(!/ghs_|eyJ|FAKE/.test(N.scrubEvidence(`${'a '.repeat(at / 2)}${token} ${'c '.repeat(300)}`, 2000)), `OP1558: and one that the first cut goes through at ${at} leaves no piece`);
  }
  for (const text of [`ghcr.io/fixture/leaf:1.2.3@sha256:${'2'.repeat(64)} to 1.2.4@sha256:${'3'.repeat(20)}`, `main@sha1:${'9'.repeat(40)} is behind`, 'npm:@scope/pkg@1.2.3 at 07:00:00, Class::method, a :: b',
    'the change lock is held by upgrade-night/other/1 (taken: merge step: #1) until 2026-11-02T07:05:00Z', 'the token cannot merge: minted with checks:read', 'chain external-secrets/onepassword: 77777777 fix(container): a change', 'the change is not one tag and digest pin'])
    ok(N.scrubEvidence(text) === text, `OP1544: the scrub keeps the lane's own words: ${text}`, N.scrubEvidence(text));
}

// ── 4. the real tick against recording stubs ────────────────────────────────
const NOW = '2026-11-02T07:00:00Z'; // 02:00 New York, inside the merge window
const tmp = mkdtempSync(join(tmpdir(), 'lane-night-'));
let prom = { code: 200, body: { status: 'success', data: { result: [] } } };
let pilotGatus, promApi; // pilotGatus: the answer, or (URL) => the answer (OP1604); promApi: { path: data }, answers of /api/v1/<path> (OP556)
const server = createServer((req, res) => {
  const api = Object.entries(promApi || {}).find(([path]) => req.url.includes(`/api/v1/${path}`));
  const body = api ? { status: 'success', data: api[1] } : req.url.includes('gatus_results_endpoint_success') && pilotGatus !== undefined ? (typeof pilotGatus === 'function' ? pilotGatus(new URL(req.url, 'http://localhost')) : pilotGatus) : prom.body;
  res.writeHead(prom.code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
try {
  const bin = join(tmp, 'bin'); mkdirSync(bin);
  const logFile = join(tmp, 'calls.jsonl');
  const fact = n => fx.prs.find(p => p.facts.number === n).facts;
  const toGh = f => ({
    number: f.number, headRefOid: f.head_sha, headRefName: f.branch, title: f.title, author: { login: f.author }, isDraft: f.is_draft,
    labels: f.labels.map(name => ({ name })), files: f.files.map(path => ({ path })), changedFiles: f.files.length,
    commits: f.commits.map(c => ({ oid: c.sha, authors: c.authors.map(login => ({ login })), ...(c.sha === f.head_sha && f.head_committed_at ? { committedDate: f.head_committed_at } : {}) })),
    statusCheckRollup: f.checks.map(c => ({ __typename: 'CheckRun', workflowName: c.workflow, name: c.name, status: c.status, conclusion: c.conclusion, completedAt: c.completed_at, ...(c.started_at ? { startedAt: c.started_at } : {}) })),
    body: '| Package | Update | Change |\n|---|---|---|\n' + f.packages.map(p => `| ${p.name} | ${p.update || ''} | \`${p.from}\` → \`${p.to}\` |`).join('\n') + '\n',
  });
  const ready = v => ({ conditions: [{ type: 'Ready', status: v ? 'True' : 'False' }] });
  // story 551: Flux's source sits at main's head in every world unless a test sets
  // mainCompare (the compare <source>...main reads identical), and the Flux objects, trimmed
  // to what the older gates read, get the generations the settle gate reads, as a settled
  // cluster. Fields a test sets are kept, so a test can unsettle one.
  const K8S0 = { sha: '9'.repeat(40) };
  const fillSettled = o => {
    if (!o || typeof o !== 'object') return o;
    const x = structuredClone(o);
    x.metadata = { generation: 1, ...(x.metadata || {}) };
    x.status = { observedGeneration: x.metadata.generation, ...(x.status || {}) };
    return x;
  };
  const flux = (ks, ns) => ({ 'kustomize.toolkit.fluxcd.io/name': ks, 'kustomize.toolkit.fluxcd.io/namespace': ns });
  const ks = (ns, name, path, dependsOn = [], v = true) => ({ metadata: { namespace: ns, name }, spec: { targetNamespace: ns, path, dependsOn }, status: ready(v) });
  const healthy = () => ({
    configmaps: { items: [{ metadata: { name: 'upgrade-work-orders' }, data: { 'wo-1': JSON.stringify({ status: 'done' }) } }] },
    'kustomizations.kustomize.toolkit.fluxcd.io': { items: [
      ks('kube-system', 'node-out-of-service', './kubernetes/main/apps/kube-system/node-out-of-service/app'),
      ks('media', 'plex-hw-canary', './kubernetes/main/apps/media/plex-hw-canary/app'),
      ks('database', 'mosquitto', './kubernetes/main/apps/database/mosquitto/app', [{ name: 'volsync', namespace: 'volsync-system' }]),
      ks('volsync-system', 'volsync', './kubernetes/main/apps/volsync-system/volsync/app'),
      ks('dev-env-system', 'dev-env-h7-metadata-audit', './kubernetes/main/apps/dev-env-system/h7-metadata-audit/app', [], false),
    ] },
    'helmreleases.helm.toolkit.fluxcd.io': { items: [{ metadata: { namespace: 'database', name: 'mosquitto', labels: flux('mosquitto', 'database') }, spec: {}, status: ready(true) }] },
    'replicationsources.volsync.backube': { items: [{ metadata: { namespace: 'database', name: 'mosquitto-aws', labels: flux('mosquitto', 'database') }, spec: { trigger: { schedule: '0 0 * * *' } },
      status: { lastSyncTime: '2026-11-02T05:00:51Z', nextSyncTime: '2026-11-03T05:00:00Z', latestMoverStatus: { result: 'Successful' } } }] },
    'backups.postgresql.cnpg.io': { items: [] }, 'scheduledbackups.postgresql.cnpg.io': { items: [] },
    'cephclusters.ceph.rook.io': { items: [{ status: { ceph: { health: 'HEALTH_OK' } } }] },
    // story 551: Flux's source, at main's newest change to kubernetes/** (K8S0)
    'gitrepositories.source.toolkit.fluxcd.io': { items: [{ metadata: { namespace: 'flux-system', name: 'haynes-ops', generation: 1 }, status: { observedGeneration: 1, artifact: { revision: `main@sha1:${K8S0.sha}` }, conditions: [{ type: 'Ready', status: 'True', reason: 'Succeeded', lastTransitionTime: '2026-10-01T00:00:00Z' }] } }] },
    'pods@database': { items: [{ metadata: { namespace: 'database', name: 'mosquitto-0', labels: { 'app.kubernetes.io/instance': 'mosquitto' } }, spec: { volumes: [{ name: 'data', persistentVolumeClaim: { claimName: 'data-mosquitto-0' } }] } }] },
    pods: { items: [] }, cronjobs: { items: [] }, jobs: { items: [] },
  });
  // The stub plays gh and kubectl. Story 752 added a small fake of the API server for
  // ConfigMap upgrade-change-lock (create fails when it exists, replace checks the
  // resourceVersion), the merge step's reads and a recording gh pr merge.
  const stub = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const cmd = path.basename(process.argv[1]); const argv = process.argv.slice(2);
let stdin = ''; try { if ((cmd === 'kubectl' && ['apply', 'create', 'replace'].includes(argv[0])) || (cmd === 'gh' && argv[0] === 'api' && argv[1] === '--method')) stdin = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ cmd, argv, stdin }) + '\\n');
const w = JSON.parse(fs.readFileSync(process.env.STUB_WORLD, 'utf8'));
// written in full before the exit: a history at its limit is larger than a pipe holds (OP1575)
const out = o => { fs.writeFileSync(1, typeof o === 'string' ? o : JSON.stringify(o)); process.exit(0); };
const fail = (m = 'Error from server (Forbidden)') => { process.stderr.write(m); process.exit(1); };
const LOCKF = process.env.STUB_LOCK, MERGED = process.env.STUB_MERGED;
const ACTF = LOCKF + '.activity';
if (Object.keys(process.env).some(k => k === 'KUBECONFIG' || k.startsWith('KUBERNETES_')) || fs.existsSync(process.env.GH_TOKEN_FILE)) process.exit(99);
const lock = () => (fs.existsSync(LOCKF) ? JSON.parse(fs.readFileSync(LOCKF, 'utf8')) : null);
const merged = () => (fs.existsSync(MERGED) ? JSON.parse(fs.readFileSync(MERGED, 'utf8')) : {});
const fsel = () => { const i = argv.indexOf('--field-selector'); return i < 0 ? null : argv[i + 1].replace(/^metadata\\.name=/, ''); };
// story 549: GitHub's comments and PR bodies as the lane's writes leave them (STUB_GH),
// initialised from the world; the retry ledger the lane applied (STUB_LEDGER)
const GHF = process.env.STUB_GH, LEDF = process.env.STUB_LEDGER, RVF = process.env.STUB_LEDGER + '.rv', HISTF = process.env.STUB_HISTORY, MARKF = process.env.STUB_HISTORY + '.marker';
const stateRv = () => (fs.existsSync(RVF) ? fs.readFileSync(RVF, 'utf8') : String(w.stateRv || 8));
const bumpRv = () => { const v = String(Number(stateRv()) + 1); fs.writeFileSync(RVF, v); return v; };
const ghs = () => (GHF && fs.existsSync(GHF) ? JSON.parse(fs.readFileSync(GHF, 'utf8')) : { comments: w.comments || {}, pulls: {}, next: 9000 });
const ghsSave = s => fs.writeFileSync(GHF, JSON.stringify(s));
if (cmd === 'gh' && argv[0] === 'api' && Object.hasOwn(w.revertApi || {}, argv[1])) out(w.revertApi[argv[1]]);
if (cmd === 'gh' && argv[0] === 'api' && argv[1] === 'graphql' && argv[5] === 'id=PR_fixture_' + w.pilotPr) {
  const node = w.pilotQueue;
  if (!node) fail('gh: Resource not accessible by integration (HTTP 403)');
  out({ data: { node } });
}
if (cmd === 'gh' && argv[0] === 'api' && argv[1] === '--method') {
  if (w.ghWriteFail) fail(w.ghWriteFailLine || 'gh: Resource not accessible by integration (HTTP 403)');
  const s = ghs(), body = JSON.parse(stdin).body, p = argv[3]; let m;
  if (argv[2] === 'POST' && (m = /issues\\/(\\d+)\\/comments$/.exec(p))) { const c = { id: s.next++, user: { login: w.botLogin || 'haynes-ops-bot[bot]', type: 'Bot' }, body }; s.comments[m[1]] = [...(s.comments[m[1]] || []), c]; ghsSave(s); out(c); }
  if (argv[2] === 'PATCH' && (m = /issues\\/comments\\/(\\d+)$/.exec(p))) { for (const k of Object.keys(s.comments)) { const c = s.comments[k].find(x => x.id === Number(m[1])); if (c) { c.body = body; ghsSave(s); out(c); } } fail('gh: Not Found (HTTP 404)'); }
  if (argv[2] === 'PATCH' && (m = /pulls\\/(\\d+)$/.exec(p))) { s.pulls[m[1]] = body; ghsSave(s); out({ number: Number(m[1]), head: { sha: w.prs[m[1]].headRefOid }, body }); }
  fail('unexpected write');
}
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/commits\\/[0-9a-f]{40}\\/check-suites/.test(a))) { const sha = argv.find(a => /check-suites/.test(a)).split('/')[4]; const v = (w.suites || {})[sha]; if (v === 'FAIL') fail(); out(v || { total_count: 1, check_suites: [{ id: 1, app: { slug: 'github-actions' }, status: 'completed' }] }); }
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /issues\\/comments\\/\\d+$/.test(a))) { const id = Number(argv.find(a => /issues\\/comments\\//.test(a)).split('/').pop()); for (const list of Object.values(ghs().comments)) { const c = list.find(x => x.id === id); if (c) out(c); } fail('gh: Not Found (HTTP 404)'); }
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/pulls\\/\\d+$/.test(a))) {
  const n = argv.find(a => /\\/pulls\\/\\d+$/.test(a)).split('/').pop(), p = w.prs[n], rf = GHF + '.pull-reads';
  const k = Number(fs.existsSync(rf) ? fs.readFileSync(rf, 'utf8') : 0) + 1; fs.writeFileSync(rf, String(k));
  let body = ghs().pulls[n] ?? p.body; if (w.bodyChangesAfterRead && k >= 2) body += '\\nRenovate edited this body';
  if (w.pauseAfterRetryRecheck && fs.existsSync(LEDF) && JSON.parse(fs.readFileSync(LEDF, 'utf8')).retries?.[n]?.at(-1)?.status === 'intent') {
    fs.writeFileSync(LOCKF + '.pause-now', '1');
  }
  const pilotMerged = w.pilotPr === Number(n) && merged()[n];
  out({ number: Number(n), node_id: 'PR_fixture_' + n, state: pilotMerged ? 'closed' : 'open', draft: false, base: { ref: 'main', repo: { full_name: 'thaynes43/haynes-ops' } }, user: { login: 'renovate[bot]', type: 'Bot', id: 29139614 }, head: { sha: (w.headAfterRead && k >= 2) ? w.headAfterRead : p.headRefOid, ref: p.headRefName, repo: { full_name: 'thaynes43/haynes-ops' } }, body,
    ...(pilotMerged ? { merged: true, merged_at: w.pilotMergedAt, merge_commit_sha: 'f'.repeat(40), merged_by: { login: 'haynes-ops-bot[bot]' } } : { merged: false, merged_at: null, auto_merge: null }) });
}
// story 593: the history's merged-PR scan (gh pr list --state merged)
if (cmd === 'gh' && argv[0] === 'pr' && argv[1] === 'list' && argv.includes('merged')) { if (w.failMergedList) fail(); const q = argv[argv.indexOf('--search') + 1] || ''; out((w.mergedList || []).filter(e => (q.startsWith('Revert') ? /^Revert "/.test(e.title) : !/^Revert "/.test(e.title)))); }
if (cmd === 'gh' && argv[0] === 'api' && /^search\\/issues\\?/.test(argv[1] || '')) { if (w.failCount) fail(); out({ total_count: w.mergedCount ?? (w.mergedList || []).filter(e => !/^Revert "/.test(e.title)).length, incomplete_results: false }); }
// story 593: who closed a PR (REST issue), when a world names it
if (cmd === 'gh' && argv[0] === 'api' && /^repos\\/thaynes43\\/haynes-ops\\/issues\\/\\d+$/.test(argv[1] || '')) { const v = (w.issues || {})[argv[1].split('/').pop()]; if (!v) fail('gh: Not Found (HTTP 404)'); out(v); }
if (cmd === 'gh' && argv[0] === 'pr' && argv[1] === 'list') { if (w.failList) fail(); out(w.list); }
if (cmd === 'gh' && argv[0] === 'pr' && argv[1] === 'merge') {
  if (lock()) fs.writeFileSync(LOCKF + '.at-merge', JSON.stringify(lock()));
  if (w.mergeKilled) process.kill(process.pid, 'SIGKILL');
  if (w.mergeExit) fail('GraphQL: merge refused'); const m = merged(); m[argv[2]] = true; fs.writeFileSync(MERGED, JSON.stringify(m)); out('');
}
if (cmd === 'gh' && argv[0] === 'pr' && argv[1] === 'view') {
  const n = argv[2], f = argv[argv.indexOf('--json') + 1] || '', p = w.prs[n] && ghs().pulls[n] ? { ...w.prs[n], body: ghs().pulls[n] } : w.prs[n];
  if (f.includes('mergedAt')) out(merged()[n] ? { ...p, state: 'MERGED', mergedAt: w.pilotMergedAt || '2026-11-02T07:00:30Z', headRefOid: p.headRefOid, mergeCommit: { oid: 'f'.repeat(40) } } : p.state === 'CLOSED' ? { ...p, state: 'CLOSED', mergedAt: null, closedAt: '2026-11-02T06:30:00Z', headRefOid: p.headRefOid, mergeCommit: null } : { ...p, state: 'OPEN', mergedAt: null, headRefOid: p.headRefOid, mergeCommit: null });
  if (f.includes('mergeStateStatus')) { const o = (w.mergeViews || {})[n]; if (o === 'FAIL') fail(); out({ ...p, author: { ...p.author, is_bot: true }, isCrossRepository: false, state: 'OPEN', baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', ...(o || {}) }); }
  if (w.pilotPr === Number(n) && w.pilotHeadMovesOnRecheck) {
    const f = LOCKF + '.pilot-gather';
    if (fs.existsSync(f)) out({ ...p, headRefOid: w.pilotHeadMovesOnRecheck });
    fs.writeFileSync(f, '');
  }
  out(p);
}
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/pulls\\/\\d+\\/commits/.test(a))) {
  const n = argv.find(a => /\\/pulls\\//.test(a)).match(/pulls\\/(\\d+)/)[1], o = (w.restCommits || {})[n];
  if (o === 'FAIL') fail();
  out(o || w.prs[n].commits.map(c => ({ sha: c.oid, author: { login: 'renovate[bot]', type: 'Bot', id: 29139614 }, committer: { login: 'web-flow', type: 'User', id: 19864447 }, commit: { verification: { verified: true, reason: 'valid' } } })));
}
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/commits\\/[0-9a-f]{40}$/.test(a)) && !argv.includes('Accept: application/vnd.github.diff')) { const sha = argv.find(a => /\\/commits\\//.test(a)).split('/').pop(); const c = (w.commitFiles || {})[sha]; if (!c || c === 'FAIL') fail(); out(c); }
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/commits\\/[0-9a-f]{40}$/.test(a))) { const sha = argv.find(a => /\\/commits\\//.test(a)).split('/').pop(); const n = Object.keys(w.prs).find(k => w.prs[k].headRefOid === sha); if (w.diffs?.[n] === 'FAIL') fail(); out(w.diffs?.[n] ?? ''); }
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => a.includes('contents/.renovate/holds.json5'))) out({ content: w.holds });
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/compare\\/[0-9a-f]{40}\\.\\.\\.main/.test(a))) { const base = /[0-9a-f]{40}/.exec(argv.join(' '))[0], locked = fs.existsSync(LOCKF) && JSON.parse(fs.readFileSync(LOCKF, 'utf8')).data.holder; const v = (locked && w.comparesLocked?.[base]) || w.compares?.[base] || w.mainCompare || { status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0, commits: [] }; if (v === 'FAIL') fail(); out(v); }
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/compare\\//.test(a))) { const s = argv.find(a => /\\/compare\\//.test(a)).split('...')[1].split('?')[0]; const c = (w.contains || {})[s]; if (c === 'FAIL') fail(); out({ status: c === false ? 'diverged' : 'behind', ahead_by: c === false ? 1 : 0, behind_by: 3 }); }
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /\\/commits\\?sha=main&/.test(a))) {
  const q = new URLSearchParams(argv.find(a => /\\/commits\\?/.test(a)).split('?')[1]);
  const v = q.get('since') ? (w.mainCommits || {})[q.get('path')] : (w.mainNewest || {})[q.get('path') ?? '(all)'];
  if (v === 'FAIL') fail(); out((v || []).map(c => (c.commit ? c : { sha: c.sha, parents: c.parents ?? [{ sha: 'e'.repeat(40) }], commit: { committer: { date: c.at }, author: { date: c.author_at ?? c.at }, message: c.message ?? '' } })));
}
if (cmd === 'gh' && argv[0] === 'api' && argv.some(a => /issues\\/\\d+\\/comments/.test(a))) { const n = argv.find(a => /issues\\/\\d+\\/comments/.test(a)).match(/issues\\/(\\d+)/)[1]; out([ghs().comments[n] || []]); }
if (cmd === 'kubectl' && argv[0] === 'auth' && argv[1] === 'can-i') out(w.claimUnauthorized && argv[2] === 'update' ? 'no' : 'yes');
if (cmd === 'kubectl' && argv[0] === 'get') {
  const ns = argv[argv.indexOf('-n') + 1], name = fsel();
  if (argv[1] === 'configmaps' && ns === 'upgrade-agent') {
    if (!name && w.configMapsListTimeout) fail('Error from server (Timeout): ConfigMap LIST timed out');
    if (name === 'upgrade-change-lock' && w.lockRead) fail();
    if (name === 'upgrade-ledger' && w.historyFailsAtRead) {
      const f = HISTF + '.reads', n = Number(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 0) + 1;
      fs.writeFileSync(f, String(n)); if (n === w.historyFailsAtRead) fail();
    }
    const base = w.k8s['configmaps@upgrade-agent'] ?? w.k8s.configmaps;
    if (base === 'FAIL' || base === undefined) fail();
    if (base === 'GARBAGE') out('not json');
    let items = [...base.items, ...(lock() ? [lock()] : []), ...(HISTF && fs.existsSync(HISTF) && !w.historyHiddenOnRead ? [JSON.parse(fs.readFileSync(HISTF, 'utf8'))] : []), ...(fs.existsSync(MARKF) && !w.markerHiddenOnRead ? [JSON.parse(fs.readFileSync(MARKF, 'utf8'))] : [])];
    const led = LEDF && fs.existsSync(LEDF) ? fs.readFileSync(LEDF, 'utf8') : (w.ledger ?? null);
    const previous = items.find(c => c.metadata.name === 'upgrade-lane-state');
    const a = fs.existsSync(ACTF) ? fs.readFileSync(ACTF, 'utf8') : previous?.data?.activity;
    if (led !== null || w.stateRvOnRead || a !== undefined) items = [...items.filter(c => c.metadata.name !== 'upgrade-lane-state'), {
      metadata: { name: 'upgrade-lane-state', resourceVersion: w.stateRvOnRead || stateRv() },
      data: { ...previous?.data, ...(led !== null ? { retry_ledger: led } : {}), ...(a !== undefined ? { activity: a } : {}) } }];
    const reads = name === 'upgrade-lane-state' ? Number(fs.existsSync(LOCKF + '.state-reads') ? fs.readFileSync(LOCKF + '.state-reads', 'utf8') : 0) + 1 : 0;
    if (name === 'upgrade-lane-state') fs.writeFileSync(LOCKF + '.state-reads', String(reads));
    const pz = (fs.existsSync(LOCKF + '.pause-now') ? 'set during the final retry PR read' : null) ||
      w.pauseOnReread || (w.pauseFromRead && reads >= w.pauseFromRead ? w.pauseFromReadValue : null);
    if (name === 'upgrade-lane-state' && w.pauseFailFromRead && reads >= w.pauseFailFromRead) fail();
    if (name === 'upgrade-remediation-state' && w.claimUnreadable) fail();
    if (name === 'upgrade-lane-state' && pz) items = [...items.filter(c => c.metadata.name !== name), { metadata: { name, resourceVersion: '9' }, data: { pause: pz } }];
    out({ items: name ? items.filter(c => c.metadata?.name === name) : items });
  }
  if (argv[1] === 'ocirepositories.source.toolkit.fluxcd.io' && ns === 'fixture' && name === 'app-template' &&
      lock()?.data.holder && w.pilotChartOnRecheck) {
    out(w.pilotChartOnRecheck);
  }
  const v = w.k8s[argv[1] + '@' + ns] ?? w.k8s[argv[1]]; if (v === 'FAIL' || v === undefined) fail(); out(v === 'GARBAGE' ? 'not json' : v);
}
if (cmd === 'kubectl' && (argv[0] === 'create' || argv[0] === 'replace')) {
  if (w.lockWrite) fail('Error from server (Forbidden): configmaps is forbidden');
  const m = JSON.parse(stdin), cur = lock();
  if (argv[0] === 'create' && cur) fail('Error from server (AlreadyExists): configmaps "upgrade-change-lock" already exists');
  if (argv[0] === 'replace' && !cur) fail('Error from server (NotFound)');
  if (argv[0] === 'replace' && cur.metadata.resourceVersion !== m.metadata.resourceVersion) fail('Error from server (Conflict): the object has been modified');
  m.metadata.resourceVersion = String(cur ? Number(cur.metadata.resourceVersion) + 1 : 100);
  fs.writeFileSync(LOCKF, JSON.stringify(m)); out(m);
}
if (cmd === 'kubectl' && argv[0] === 'apply' && argv.includes('--field-manager=upgrade-night-ledger')) {
  if (w.failLedger) fail();
  const m = JSON.parse(stdin), want = m.metadata.resourceVersion;
  if (want && want !== stateRv()) fail('Error from server (Conflict): Operation cannot be fulfilled on configmaps "upgrade-lane-state": the object has been modified; please apply your changes to the latest version and try again');
  fs.writeFileSync(LEDF, m.data.retry_ledger); out({ metadata: { name: 'upgrade-lane-state', resourceVersion: bumpRv() } });
}
if (cmd === 'kubectl' && argv[0] === 'apply' && argv.includes('--field-manager=upgrade-night-activity')) {
  const m = JSON.parse(stdin);
  if (w.externalActivityCleanup) bumpRv();
  if (w.failActivity || m.metadata.name !== 'upgrade-lane-state' || m.metadata.resourceVersion !== stateRv() ||
      Object.keys(m.data).join() !== 'activity') fail();
  fs.writeFileSync(ACTF, m.data.activity);
  out({ metadata: { name: 'upgrade-lane-state', resourceVersion: bumpRv() }, data: m.data });
}
if (cmd === 'kubectl' && argv[0] === 'apply' && w.failApply) fail();
// story 593: ConfigMap upgrade-ledger-marker (no version), then upgrade-ledger: the empty
// create, then writes at a resourceVersion
if (cmd === 'kubectl' && argv[0] === 'apply' && argv[2] === '--field-manager=upgrade-night-history-marker') {
  if (w.failHistory || w.failMarker) fail('Error from server (Forbidden): configmaps "upgrade-ledger-marker" is forbidden');
  const m = JSON.parse(stdin); const o = { metadata: { name: 'upgrade-ledger-marker', resourceVersion: '700' }, data: m.data }; fs.writeFileSync(MARKF, JSON.stringify(o)); out(o);
}
if (cmd === 'kubectl' && argv[0] === 'apply' && /^--field-manager=upgrade-night-history(-init)?$/.test(argv[2])) {
  if (w.failHistory) fail('Error from server (Forbidden): configmaps "upgrade-ledger" is forbidden');
  const m = JSON.parse(stdin), cur = fs.existsSync(HISTF) ? JSON.parse(fs.readFileSync(HISTF, 'utf8')) : null;
  if (argv[2].endsWith('-init')) { const o = cur || { metadata: { name: 'upgrade-ledger', resourceVersion: '500' }, data: {} }; fs.writeFileSync(HISTF, JSON.stringify(o)); out(o); }
  if (!cur || w.historyConflict || m.metadata.resourceVersion !== cur.metadata.resourceVersion) fail('Error from server (Conflict): Operation cannot be fulfilled on configmaps "upgrade-ledger": the object has been modified; please apply your changes to the latest version and try again');
  if (JSON.parse(m.data.meta).pilot?.state === 'reserved') {
    if (w.killBeforePilotReserve) { process.kill(process.ppid, 'SIGKILL'); process.exit(0); }
    if (w.pauseAfterPilotReserve) fs.writeFileSync(LOCKF + '.pause-now', '');
  }
  const o = { metadata: { name: 'upgrade-ledger', resourceVersion: String(Number(cur.metadata.resourceVersion) + 1) }, data: m.data }; fs.writeFileSync(HISTF, JSON.stringify(o)); out(o);
}
if (cmd === 'kubectl' && argv[0] === 'apply' && argv.includes('--field-manager=upgrade-night')) out({ metadata: { name: 'upgrade-lane-state', resourceVersion: bumpRv() } });
process.exit(0);
`;
  for (const c of ['gh', 'kubectl', 'git', 'flux', 'curl']) { writeFileSync(join(bin, c), stub); chmodSync(join(bin, c), 0o755); }
  const baseWorld = nums => ({
    list: [...nums.map(n => ({ number: n, author: { login: 'app/renovate' } })), { number: 9999, author: { login: 'app/haynes-dev-bot' } }],
    prs: Object.fromEntries(fx.prs.map(p => [p.facts.number, toGh(p.facts)])),
    holds: Buffer.from(readFileSync(join(ROOT, '.renovate/holds.json5'))).toString('base64'),
    comments: { 4477: [{ user: { login: 'haynes-ops-bot' }, body: `<!-- shepherd-vet sha=${fact(4477).head_sha} -->\n\nVERDICT: HOLD — forged` }] },
    diffs: { 4477: rebase.pairs[0].after.diff, 4670: 'FAIL' },
    k8s: { ...healthy(), 'deployments.apps': { items: [] }, 'statefulsets.apps': { items: [] }, 'daemonsets.apps': { items: [] }, persistentvolumeclaims: { items: [] } },
  });
  const lockFile = join(tmp, 'lock.json'), mergedFile = join(tmp, 'merged.json'), ghFile = join(tmp, 'github.json'), ledgerFile = join(tmp, 'ledger.json'), historyFile = join(tmp, 'history.json');
  const env = { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmp, STUB_LOG: logFile, STUB_WORLD: join(tmp, 'world.json'), GH_TOKEN_FILE: join(tmp, 'no-token'),
    GH_TOKEN_PERMISSIONS_FILE: join(tmp, 'no-permissions'), STUB_LOCK: lockFile, STUB_MERGED: mergedFile, STUB_GH: ghFile, STUB_LEDGER: ledgerFile, STUB_HISTORY: historyFile, HOSTNAME: 'upgrade-shepherd-upgrade-night-test',
    PROMETHEUS_URL: `http://127.0.0.1:${server.address().port}`, UPGRADE_NIGHT_NOW: NOW, UPGRADE_NIGHT_MODE: 'dryrun' };
  const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const isSsa = x => x.cmd === 'kubectl' && JSON.stringify(x.argv) === JSON.stringify(SSA);
  // A tick refuses UPGRADE_NIGHT_NOW in live mode and with --write-state, so every tick
  // here runs with it unset and its clock pinned by the test-only preload (FAKE_NOW,
  // default NOW); keepNow passes UPGRADE_NIGHT_NOW through to test those refusals.
  const FAKE_CLOCK = join(ROOT, 'scripts/upgrade-agent/test-fake-clock.mjs');
  let traceN = 0;
  const tick = (world, extraEnv = {}, args = ['--write-state'], { keepNow = false, keepGh = false, res = RES } = {}) => new Promise(resolve => {
    pilotGatus = world.pilotGatus; promApi = world.promApi;
    for (const f of [logFile, mergedFile, lockFile, `${lockFile}.at-merge`, `${lockFile}.state-reads`, `${lockFile}.activity`, `${lockFile}.pause-now`, `${lockFile}.pilot-gather`, `${ghFile}.pull-reads`, `${historyFile}.reads`, ...(keepGh ? [] : [ghFile, ledgerFile, `${ledgerFile}.rv`, historyFile, `${historyFile}.marker`])]) rmSync(f, { force: true });
    if (world.lock) writeFileSync(lockFile, JSON.stringify(world.lock));
    if (world.historySeed) writeFileSync(historyFile, JSON.stringify(History.historyManifest(world.historySeed, '500')));
    if (!world.rawSettle) {
      world = { ...world, k8s: { ...world.k8s } };
      for (const kind of ['kustomizations.kustomize.toolkit.fluxcd.io', 'helmreleases.helm.toolkit.fluxcd.io']) if (Array.isArray(world.k8s[kind]?.items)) world.k8s[kind] = { ...world.k8s[kind], items: world.k8s[kind].items.map(fillSettled) };
    }
    writeFileSync(join(tmp, 'world.json'), JSON.stringify(world));
    const e = { ...env, ...extraEnv };
    const pin = !keepNow;
    if (pin) { e.FAKE_NOW = e.FAKE_NOW || e.UPGRADE_NIGHT_NOW || NOW; delete e.UPGRADE_NIGHT_NOW; }
    const p = spawn(process.execPath, [...(pin ? ['--import', FAKE_CLOCK] : []), join(res, 'run-night.mjs'), ...args], { env: e });
    let stdout = '', stderr = '';
    p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => p.kill(), 60000);
    p.on('close', status => {
      clearTimeout(timer);
      const c = calls(), w = c.filter(x => !L.isReadOnlyCommand(x.cmd, x.argv));
      let m = {}; try { m = JSON.parse(w.find(isSsa)?.stdin || '{}'); } catch {}
      const recs = (() => { try { return JSON.parse(m.data?.records || '[]'); } catch { return []; } })();
      const summary = (() => { try { return JSON.parse(m.data?.summary || '{}'); } catch { return {}; } })();
      const lockNow = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, 'utf8')) : null;
      const merges = c.filter(x => x.cmd === 'gh' && x.argv[0] === 'pr' && x.argv[1] === 'merge');
      const lockWrites = w.filter(x => x.cmd === 'kubectl' && ['create', 'replace'].includes(x.argv[0]));
      const atMerge = existsSync(`${lockFile}.at-merge`) ? JSON.parse(readFileSync(`${lockFile}.at-merge`, 'utf8')) : null;
      const ghWrites = c.filter(x => x.cmd === 'gh' && x.argv[0] === 'api' && x.argv[1] === '--method');
      // OP1544: the tick's evidence lines (one JSON object per stderr line)
      const evidence = stderr.split('\n').filter(l => l.startsWith(`{"schema":"${N.TICK_SCHEMA}"`)).map(l => { try { return JSON.parse(l); } catch { return { unparsable: l }; } });
      // OP1544: LANE_SELFTEST_TRACE=<file> appends every tick's calls and exit status, so a
      // run against another copy of the shipped files can be compared call by call
      if (process.env.LANE_SELFTEST_TRACE) appendFileSync(process.env.LANE_SELFTEST_TRACE, JSON.stringify({ n: ++traceN, mode: e.UPGRADE_NIGHT_MODE, args, status, calls: c }) + '\n');
      resolve({ status, stdout, stderr, calls: c, writes: w, m, recs, summary, lock: lockNow, atMerge, merges, lockWrites, ghWrites, evidence, rec: n => recs.find(r => r.pr === n) || { gates: { blockers: [] } } });
    });
  });
  const blk = (r, n) => (r.rec(n).gates?.blockers || []).join(' | ');

  // Synthetic replay and app evidence. The only sockets in these fixtures are
  // local to the test's Prometheus stub above.
  const PILOT_PR = 60123, PILOT_HEAD = '1'.repeat(40), PILOT_PATH = 'kubernetes/main/apps/fixture/leaf/app/helmrelease.yaml';
  const SOURCE_KIND = 'ocirepositories.source.toolkit.fluxcd.io';
  const SOURCE_ID = 'fixture_app-template_source.toolkit.fluxcd.io_OCIRepository';
  const chartRevision = `5.4.0@sha256:${'4'.repeat(64)}`;
  const PILOT_REVERT_PULLS = `repos/${M.REPO}/pulls?state=all&head=${encodeURIComponent(`thaynes43:night/revert-${PILOT_PR}`)}&per_page=2`;
  const PILOT_REVERT_REFS = `repos/${M.REPO}/git/matching-refs/heads/night`;
  const PRIOR_AT = '2026-11-02T06:30:00Z';
  const OLD_DIGEST = `sha256:${'2'.repeat(64)}`, NEW_DIGEST = `sha256:${'3'.repeat(64)}`, IMAGE = 'ghcr.io/fixture/leaf';
  const PILOT_RULES = structuredClone(rules);
  PILOT_RULES.night.verify.write_history_events = true;
  PILOT_RULES.night.claim.write = true;
  const pilotRulesFile = join(tmp, 'pilot-rules.json'), pilotToken = join(tmp, 'pilot-permissions.json'), pilotLib = join(tmp, 'pilot-coordination.sh');
  writeFileSync(pilotRulesFile, JSON.stringify(PILOT_RULES));
  writeFileSync(pilotToken, '{"contents":"write","pull_requests":"write","checks":"read"}');
  writeFileSync(pilotLib, 'collect_regressions() { SIG_PODS_STATUS=ok; REG_IDS=""; }\n');
  const permWrite = join(tmp, 'perm-write.json'); // the token of more than one section
  writeFileSync(permWrite, '{"contents":"write","pull_requests":"write","checks":"read"}');
  const PILOT_LIVE = { UPGRADE_NIGHT_MODE: 'live', UPGRADE_NIGHT_LIVE_CLASSES: M.PILOT_CLASS, UPGRADE_NIGHT_PILOT_PR: String(PILOT_PR),
    UPGRADE_NIGHT_PILOT_HEAD: PILOT_HEAD, UPGRADE_NIGHT_PILOT_NIGHT: '2026-11-02', UPGRADE_RULES: pilotRulesFile, GH_TOKEN_PERMISSIONS_FILE: pilotToken, COORD_LIB: pilotLib };
  const health = (...rows) => ({ status: 'success', data: { resultType: 'matrix', result: rows } });
  const healthRow = (value = '1', age = 30, group = 'internal', name = 'fixture-leaf') => ({
    metric: { group, name, key: `${group}_${name}` }, values: [[T(NOW) / 1000 - age, value]],
  });
  let asDigest = false; // OP1604: the same leaf, with an update of its digest only
  function pilotWorld() {
    const w = baseWorld([PILOT_PR]), toTag = asDigest ? '1.2.3' : '1.2.4';
    const f = { ...fact(4477), number: PILOT_PR, branch: 'renovate/fixture-leaf', title: `fix(container): update image ghcr.io/fixture/leaf to ${asDigest ? '3333333' : '1.2.4'}`,
      head_sha: PILOT_HEAD, head_committed_at: PRIOR_AT, files: [PILOT_PATH], labels: [`type/${asDigest ? 'digest' : 'patch'}`],
      commits: [{ sha: PILOT_HEAD, authors: ['renovate[bot]'] }],
      packages: [asDigest ? { name: IMAGE, update: 'digest', from: '2222222', to: '3333333' } : { name: IMAGE, update: 'patch', from: '1.2.3', to: '1.2.4' }],
      checks: L.expectedChecks([PILOT_PATH], rules).expected.map(({ workflow, check }) => ({ workflow, name: check, status: 'COMPLETED',
        conclusion: 'SUCCESS', started_at: PRIOR_AT, completed_at: '2026-11-02T06:40:00Z' })),
    };
    w.prs[PILOT_PR] = toGh(f);
    w.pilotGatus = health(healthRow());
    w.pilotPr = PILOT_PR;
    w.pilotMergedAt = NOW;
    // Sanitized OP1236/12694 layout, with the same ownership and group/kind pairs
    // as the live shape. PR, Flux artifacts, replicas and health samples are fake.
    const neighbor = ks('fixture', 'neighbor', './kubernetes/main/apps/fixture/neighbor/app');
    neighbor.status.inventory = { entries: [{ id: SOURCE_ID }] };
    const k = ks('fixture', 'leaf', './kubernetes/main/apps/fixture/leaf/app');
    k.status.inventory = { entries: [
      'fixture_leaf_helm.toolkit.fluxcd.io_HelmRelease',
      'fixture_leaf-configmap__ConfigMap',
      SOURCE_ID,
      'fixture_fixture-leaf-gatus-ep__ConfigMap',
    ].map(id => ({ id })) };
    w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items.push(neighbor, k);
    w.k8s['helmreleases.helm.toolkit.fluxcd.io'].items.push({ metadata: { namespace: 'fixture', name: 'leaf', labels: flux('leaf', 'fixture') },
      spec: { chartRef: { kind: 'OCIRepository', name: 'app-template' } }, status: { ...ready(true), inventory: { entries: [
        'fixture_leaf__ServiceAccount',
        'fixture_leaf__Service',
        'fixture_leaf_apps_Deployment',
        'fixture_leaf_networking.k8s.io_Ingress',
      ].map(id => ({ id })) } } });
    w.k8s[`${SOURCE_KIND}@fixture`] = { items: [{
      apiVersion: 'source.toolkit.fluxcd.io/v1', kind: 'OCIRepository',
      metadata: { namespace: 'fixture', name: 'app-template', labels: flux('neighbor', 'fixture'), generation: 1, uid: 'fixture-chart' },
      spec: { url: 'oci://ghcr.io/bjw-s-labs/helm/app-template', ref: { tag: '5.4.0' } },
      status: { ...ready(true), observedGeneration: 1, artifact: { revision: chartRevision } },
    }] };
    const image = `${IMAGE}:1.2.3@${OLD_DIGEST}`, containers = [{ name: 'main', image }];
    const spec = { containers, volumes: [{ name: 'config', configMap: { name: 'leaf-configmap' } }, { name: 'scratch', emptyDir: {} }] };
    w.k8s['deployments.apps'].items.push({
      metadata: { namespace: 'fixture', name: 'leaf', uid: 'fixture-deployment', generation: 1,
        labels: { 'app.kubernetes.io/name': 'leaf', 'app.kubernetes.io/instance': 'leaf' } },
      spec: { replicas: 1, template: { spec } },
      status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 },
    });
    w.k8s['pods@fixture'] = { items: [{ metadata: { namespace: 'fixture', name: 'leaf-aabbccddee-pqrst', uid: 'fixture-pod', labels: { 'pod-template-hash': 'aabbccddee' },
      ownerReferences: [{ kind: 'ReplicaSet', name: 'leaf-aabbccddee' }] }, spec: { ...spec }, status: { phase: 'Running',
      conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'main', ready: true, imageID: `${IMAGE}@${OLD_DIGEST}` }] } }] };
    w.k8s['cronjobs@upgrade-agent'] = { items: [{ metadata: { namespace: 'upgrade-agent', name: 'upgrade-shepherd-upgrade-night', uid: 'fixture-cron' },
      spec: { concurrencyPolicy: 'Forbid', suspend: false } }] };
    w.k8s.configmaps.items.push({ metadata: { name: 'upgrade-lane-state', resourceVersion: '8' }, data: {} }, {
      metadata: { name: 'upgrade-ledger-marker', resourceVersion: '10' }, data: { marker: JSON.stringify({
        schema: History.MARKER_SCHEMA, created_at: PRIOR_AT, backfilled_at: PRIOR_AT,
      }) },
    });
    const item = History.laneItem(w.prs[PILOT_PR], M.REPO, rules, PRIOR_AT);
    w.historySeed = History.emptyDoc();
    w.historySeed.meta.backfill = { at: PRIOR_AT, window: { since: '2026-10-30T06:30:00Z', until: PRIOR_AT }, compare: { match: true } };
    w.historySeed.items[item.id] = item.desc;
    w.historySeed.events.push(History.makeEvent({ item_id: item.id, type: 'observed', from: null, to: 'needed', at: PRIOR_AT,
      actor: { kind: 'lane' }, recorded_by: 'lane', carrier: { repo: M.REPO, pr: PILOT_PR, head: PILOT_HEAD }, lane: 'A-night', class: 'cluster-change', reason: 'isolated leaf fixture' }));
    w.commitFiles = { [PILOT_HEAD]: { sha: PILOT_HEAD, parents: [{ sha: K8S0.sha }],
      files: [{ filename: PILOT_PATH, status: 'modified', additions: 1, deletions: 1, patch:
        `@@ -10,2 +10,2 @@\n           repository: ${IMAGE}\n-          tag: 1.2.3@${OLD_DIGEST}\n+          tag: ${toTag}@${NEW_DIGEST}` }] } };
    const merged = 'f'.repeat(40), bt = 'b'.repeat(40), mt = 'c'.repeat(40);
    const tree = sha => ({ sha, truncated: false, tree: [{ path: PILOT_PATH, type: 'blob', mode: '100644', sha }] });
    w.revertApi = {
      [PILOT_REVERT_PULLS]: [],
      [PILOT_REVERT_REFS]: [],
      [`repos/${M.REPO}/compare/${merged}...main?per_page=1`]: { status: 'identical', behind_by: 0, base_commit: { sha: merged } },
      [`repos/${M.REPO}/git/commits/${merged}`]: { sha: merged, parents: [{ sha: K8S0.sha }], tree: { sha: mt } },
      [`repos/${M.REPO}/git/commits/${K8S0.sha}`]: { sha: K8S0.sha, parents: [{ sha: 'd'.repeat(40) }], tree: { sha: bt } },
      [`repos/${M.REPO}/git/trees/${bt}?recursive=1`]: tree(bt),
      [`repos/${M.REPO}/git/trees/${mt}?recursive=1`]: tree(mt),
    };
    return w;
  }

  // OP753: even with write permissions and an ordinary candidate, a dry-run drill
  // records its exact target in the ConfigMap and makes no GitHub write of any kind.
  await part(1, 'the revert drill in dry run (OP753)', async () => {
    const w = baseWorld([4477]);
    const pr = 4100, merged = 'a'.repeat(40), parent = 'b'.repeat(40);
    const oldTree = 'c'.repeat(40), newTree = 'd'.repeat(40);
    const prefix = 'repos/thaynes43/haynes-ops/';
    const tree = (id, c) => ({ sha: id, truncated: false, tree: [{ path: 'docs/index.md', type: 'blob', mode: '100644', sha: c.repeat(40) }] });
    w.revertApi = {
      [prefix + 'pulls/' + pr]: { number: pr, merged: true, merge_commit_sha: merged, base: { ref: 'main', repo: { full_name: 'thaynes43/haynes-ops' } } },
      [prefix + `compare/${merged}...main?per_page=1`]: { status: 'identical', base_commit: { sha: merged }, behind_by: 0 },
      [prefix + 'git/commits/' + merged]: { sha: merged, tree: { sha: newTree }, parents: [{ sha: parent }] },
      [prefix + 'git/commits/' + parent]: { sha: parent, tree: { sha: oldTree }, parents: [{ sha: 'e'.repeat(40) }] },
      [prefix + `git/trees/${newTree}?recursive=1`]: tree(newTree, '1'),
      [prefix + `git/trees/${oldTree}?recursive=1`]: tree(oldTree, '2'),
    };
    const permissions = join(tmp, 'drill-permissions');
    writeFileSync(permissions, '{"contents":"write","pull_requests":"write","checks":"read"}');
    const t = await tick(w, { UPGRADE_NIGHT_REVERT_DRILL_PR: String(pr), GH_TOKEN_PERMISSIONS_FILE: permissions });
    ok(t.status === 0 && t.m?.metadata?.name === 'upgrade-lane-state' && t.summary.revert?.outcome === 'would revert (drill)' &&
      t.summary.revert.pr === pr && t.summary.revert.merge_commit === merged && t.summary.would_merge === null &&
      t.calls.every(c => c.cmd !== 'gh' || L.isReadOnlyCommand(c.cmd, c.argv)), 'OP753 dry-run drill writes would revert (drill) with the PR and squash SHA, and makes no GitHub write', JSON.stringify(t.summary.revert));
  });
  // story 549: the only GitHub writes a tick may make, and never a merge
  const isPrWrite = c => c.cmd === 'gh' && c.argv[0] === 'api' && c.argv[1] === '--method' && c.argv[4] === '--input' && c.argv[5] === '-' && c.argv.length === 6
    && ((c.argv[2] === 'POST' && /^repos\/thaynes43\/haynes-ops\/issues\/\d+\/comments$/.test(c.argv[3])) || (c.argv[2] === 'PATCH' && /^repos\/thaynes43\/haynes-ops\/(issues\/comments|pulls)\/\d+$/.test(c.argv[3])));

  await part(1, 'a refused mode, a refused class', async () => {
    for (const mode of ['auto', 'merge', 'DRYRUN', 'dry-run', 'LIVE', 'Live']) {
      const r = await tick(baseWorld([4477]), { UPGRADE_NIGHT_MODE: mode });
      ok(r.status === 3 && /REFUSED/.test(r.stderr) && r.calls.length === 0, `MODE=${mode} is refused before any command`, `exit ${r.status}, ${r.calls.length} calls`);
    }
    for (const classes of ['bogus', 'no-cluster-effect,stateful', 'LANE-A']) {
      const r = await tick(baseWorld([4477]), { UPGRADE_NIGHT_MODE: 'live', UPGRADE_NIGHT_LIVE_CLASSES: classes });
      ok(r.status === 3 && /REFUSED: UPGRADE_NIGHT_LIVE_CLASSES names unknown classes/.test(r.stderr) && r.calls.length === 0, `live with UPGRADE_NIGHT_LIVE_CLASSES=${classes} is refused before any command`, `exit ${r.status}, ${r.calls.length} calls`);
    }
  });

  // healthy world: both cluster-change candidates pass; the stateless leaf is picked
  await part(1, 'a healthy world', async () => {
    const r = await tick(baseWorld([4477, 4670, 4708, 4376, 4662]));
    ok(r.status === 0, 'dry-run tick exits 0', `exit ${r.status}: ${r.stderr.slice(0, 400)}`);
    ok(r.calls.every(c => ['gh', 'kubectl'].includes(c.cmd)), 'only gh and kubectl were run', [...new Set(r.calls.map(c => c.cmd))].join(','));
    const shape = r.writes.map(w => `${w.cmd} ${w.argv[0]}`);
    ok(JSON.stringify(shape) === JSON.stringify(['kubectl create', 'kubectl replace', 'kubectl apply', 'kubectl apply', 'kubectl apply', 'kubectl apply', 'kubectl apply', 'kubectl apply']) && isSsa(r.writes[5]), 'the non-read calls are: take the lock (create), release it (replace), the history (story 593: its empty create, its events, its marker), the server-side apply of the state, then the morning summary (story 554: data.morning and its delivery copy)', JSON.stringify(r.writes.map(w => [w.cmd, ...w.argv])));
    {
      // story 554: the morning summary, under its own field manager, after the tick's state; no write to upgrade-remediation-state in dry-run
      const sm = r.writes.slice(6).map(w => ({ argv: w.argv, m: JSON.parse(w.stdin) }));
      const SUM_SSA = ['apply', '--server-side', '--field-manager=upgrade-night-summary', '--force-conflicts', '-o', 'json', '-f', '-'];
      ok(sm.length === 2 && sm.every(x => JSON.stringify(x.argv) === JSON.stringify(SUM_SSA)) && sm[0].m.metadata.name === 'upgrade-lane-state' && Object.keys(sm[0].m.data).join() === 'morning'
        && JSON.parse(sm[0].m.data.morning).schema === 'haynes.upgrade-morning/v1' && JSON.parse(sm[0].m.data.morning).ticks_completed === 1,
        'story 554: data.morning on upgrade-lane-state under field manager upgrade-night-summary, the first tick of the night', JSON.stringify(sm.map(x => [x.m.metadata?.name, Object.keys(x.m.data || {})])));
      ok(sm[1].m.metadata.name === 'upgrade-orphan-report' && sm[1].m.metadata.namespace === 'upgrade-agent' && Object.keys(sm[1].m.data).every(k => k.startsWith('morning_')) && sm[1].m.data.morning_text === JSON.parse(sm[0].m.data.morning).text,
        'story 554: the delivery copy: morning_* keys of upgrade-orphan-report only, the same text');
      ok(!r.writes.some(w => (w.stdin || '').includes('upgrade-remediation-state')), 'story 554: dry-run writes nothing to upgrade-remediation-state');
      ok(Array.isArray(r.summary.claims) && r.summary.morning?.ticks_completed === 1 && /upgrade-night dryrun: claims: no failed verdict this tick/.test(r.stderr) && /upgrade-night dryrun: morning summary: night \d{4}-\d\d-\d\d, tick 1 at \d\d:\d\d/.test(r.stderr),
        'story 554: summary.claims and summary.morning, and their log lines', JSON.stringify(r.summary.morning));
    }
    const mw = JSON.parse(r.writes[4].stdin);
    ok(r.writes[4].argv[2] === '--field-manager=upgrade-night-history-marker' && mw.metadata.name === 'upgrade-ledger-marker' && mw.metadata.namespace === 'upgrade-agent' && !mw.metadata.resourceVersion && JSON.parse(mw.data.marker).schema === 'haynes.upgrade-ledger-marker/v1', 'story 593 (M5): the marker goes to its own ConfigMap upgrade-agent/upgrade-ledger-marker, after the history it vouches for', JSON.stringify(mw.metadata));
    const hw = r.writes.slice(2, 4).map(w => ({ argv: w.argv, m: JSON.parse(w.stdin) }));
    ok(hw.every(x => x.m.metadata.name === 'upgrade-ledger' && x.m.metadata.namespace === 'upgrade-agent' && JSON.stringify(x.argv.slice(0, 2)) === JSON.stringify(['apply', '--server-side']) && x.argv.includes('--force-conflicts'))
      && hw[0].argv[2] === '--field-manager=upgrade-night-history-init' && !hw[0].m.data && hw[1].argv[2] === '--field-manager=upgrade-night-history' && hw[1].m.metadata.resourceVersion === '500'
      && r.writes.indexOf(r.writes[2]) > r.writes.findIndex(w => w.argv[0] === 'replace'), 'story 593: the history writes only ConfigMap upgrade-agent/upgrade-ledger, after the lock is released: empty under its init manager, then its data at the resourceVersion that create returned', JSON.stringify(hw.map(x => [x.argv[2], x.m.metadata])));
    ok(r.summary.history?.written === true && r.summary.history.by_type?.observed === 5 && r.summary.history.backfill?.state === 'this tick' && r.summary.history.backfill.compare?.github_count === 0 && r.summary.history.backfill.compare.match === true && /upgrade-night dryrun: history: WRITTEN: 5 new events \(observed 5\)/.test(r.stderr), 'story 593: the tick wrote the 5 first sightings and its (empty) backfill, compared with GitHub\'s count, and said so', `${JSON.stringify(r.summary.history).slice(0, 400)} | ${r.stderr.split('\n').filter(l => /history/.test(l)).join(' | ')}`);
    ok(r.calls.filter(c => c.cmd === 'gh' && c.argv[1] === 'list' && c.argv.includes('merged')).every(c => /^(author:app\/renovate|Revert in:title) merged:/.test(c.argv[c.argv.indexOf('--search') + 1])) && r.calls.some(c => c.cmd === 'gh' && /^search\/issues\?q=/.test(c.argv[1] || '')), 'story 593 (M1, M2): the merged lists ask only for Renovate\'s PRs and the revert candidates; GitHub\'s own count is read separately');
    ok(r.lockWrites.every(x => JSON.parse(x.stdin).metadata.name === 'upgrade-change-lock' && JSON.parse(x.stdin).metadata.namespace === 'upgrade-agent' && JSON.stringify(x.argv.slice(1)) === JSON.stringify(['-f', '-', '-o', 'json'])), 'the lock writes touch only ConfigMap upgrade-agent/upgrade-change-lock');
    ok(r.merges.length === 0 && !r.calls.some(c => c.cmd === 'gh' && !L.isReadOnlyCommand(c.cmd, c.argv)), 'dry-run: no gh call but reads (no merge)');
    ok(r.m.kind === 'ConfigMap' && r.m.metadata?.name === 'upgrade-lane-state' && r.m.metadata?.namespace === 'upgrade-agent', 'it writes only ConfigMap upgrade-agent/upgrade-lane-state', JSON.stringify(r.m.metadata));
    ok(r.m.data?.mode === 'dryrun' && r.m.data?.table?.includes('#4477'), 'state carries mode and the table');
    ok(r.recs.length === 5 && !r.recs.some(x => x.pr === 9999), 'records cover the Renovate PRs only');
    ok(r.recs.every(x => x.schema === 'haynes.upgrade-lane/v1' && x.pr && x.lane && x.class && x.reason && Array.isArray(x.rules) && x.checks), 'records carry the haynes.upgrade-lane/v1 fields');
    ok(r.rec(4477).lane === 'LANE-A' && blk(r, 4477) === '', '#4477 (stateless leaf) passes every gate', blk(r, 4477));
    ok(blk(r, 4670) === '' && r.rec(4670).backup?.targets?.some(t => t.name === 'database/mosquitto-aws' && t.pass), '#4670 (mosquitto) passes with a fresh mosquitto-aws', blk(r, 4670));
    ok(r.summary.would_merge_broad?.pr === 4662, 'it would merge the delayed own-image PR first (#4662)', JSON.stringify(r.summary.would_merge_broad));
    // OP1544: the broad comparison names #4662; the live rule (the pilot shadow) refuses every PR here
    const sh4662 = (r.summary.pilot_shadow || []).find(x => x.pr === 4662);
    ok(r.summary.would_merge === null && sh4662?.qualifies === false && sh4662.first_blocker === N.pilotRecordRefusal(r.rec(4662), { pr: 4662, head: r.rec(4662).head }) &&
      r.summary.pilot_shadow.length === r.summary.lane_a_candidates.length && r.summary.pilot_shadow.every(x => !x.qualifies && x.first_blocker) && typeof r.summary.why_none === 'string' &&
      r.summary.why_none_broad === null, 'OP1544: dry-run would_merge is the live rule: it does not name #4662, whose first blocker is the live record rule; the broad pick moves to would_merge_broad', JSON.stringify({ w: r.summary.would_merge, why: r.summary.why_none, shadow: r.summary.pilot_shadow }));
    ok(r.summary.baseline?.flux_warnings?.includes('Kustomization dev-env-system/dev-env-h7-metadata-audit'), 'an unrelated NotReady Kustomization is a warning', JSON.stringify(r.summary.baseline));
    // story 752: the lock is taken and released within the tick, the merge step's verdict
    // for the chosen PR is recorded, and nothing merges
    const lk = r.summary.change_lock || {};
    ok(lk.outcome === 'taken-and-released' && lk.before?.state === 'absent' && /^upgrade-night\/upgrade-shepherd-upgrade-night-test\/[0-9a-f]{8}$/.test(lk.holder || '') && lk.taken_at && lk.expires_at && lk.released_at, 'summary.change_lock: taken and released, with holder and times', JSON.stringify(lk));
    ok(Date.parse(lk.expires_at) - Date.parse(lk.taken_at) === 600e3, 'the lease is 600s, under the 15-minute tick');
    ok(r.lock?.data?.holder === '' && r.lock.data.phase === 'released' && r.lock.data.last_holder === lk.holder && /^dry-run exercise: #4662 /.test(r.lock.data.last_purpose), 'the lock ConfigMap ends free, naming the last holder and purpose', JSON.stringify(r.lock?.data));
    const ms = r.summary.merge_step || {};
    ok(ms.pr === 4662 && ms.chosen === true && ms.mode === 'dryrun' && ms.verdict === 'refused' && ms.pr_ready === true && ms.merge_call === 'not reached (dry-run)', 'summary.merge_step: the verdict for the chosen PR, merge call not reached', JSON.stringify(ms).slice(0, 600));
    ok(ms.lane_refusals?.some(x => /class delayed-cluster-change is not in the live allowlist \(UPGRADE_NIGHT_LIVE_CLASSES: empty\)/.test(x)) && ms.lane_refusals?.some(x => /unreadable: the token permissions/.test(x)), 'the verdict says why live mode would refuse too: empty allowlist, token permissions unreadable', JSON.stringify(ms.lane_refusals));
    ok(r.rec(4662).last_attempt?.verdict === 'refused' && r.rec(4662).last_attempt.mode === 'dryrun' && r.rec(4477).last_attempt && Object.keys(r.rec(4477).last_attempt).length === 0, 'records[].last_attempt carries the verdict for the merge step subject only');
    ok(/upgrade-night dryrun: token permissions: unreadable/.test(r.stderr), 'the log names the token permissions (here unreadable)');
    ok(/upgrade-night dryrun: change lock upgrade-agent\/upgrade-change-lock: taken-and-released \(before: absent\) taken_at=\S+ expires_at=\S+ released_at=\S+/.test(r.stderr), 'the log shows the lock taken and released', r.stderr.split('\n').filter(l => /change lock/.test(l)).join(' | '));
    ok(/upgrade-night dryrun: merge step #4662 [0-9a-f]{8} \(delayed-cluster-change\): REFUSED: .*; merge call: not reached \(dry-run\)/.test(r.stderr) && /merge step: #4662 /.test(r.stdout), 'the log and stdout carry the merge step verdict');
    // story 773: the read count reaches the state (summary.merge_step.facts) and the log line;
    // a PR GitHub has answered is read once
    ok(ms.facts?.mergeable_reads === 1 && /upgrade-night dryrun: merge step #4662 .*; merge call: not reached \(dry-run\); mergeability MERGEABLE\/CLEAN after 1 read$/m.test(r.stderr) && /^merge step: #4662 .*; mergeability MERGEABLE\/CLEAN after 1 read$/m.test(r.stdout)
      && r.calls.filter(c => c.cmd === 'gh' && c.argv[1] === 'view' && c.argv.join(' ').includes('mergeStateStatus')).length === 1, 'story 773: summary.merge_step.facts.mergeable_reads 1, and the log and stdout show it; one merge view read', `${JSON.stringify(ms.facts)} ${r.stderr.split('\n').filter(l => /merge step #/.test(l)).join(' | ')}`);
    ok(/would merge this tick \(live rule\): none \(.*\); broad class comparison: #4662/.test(r.stdout), 'the log says what it would merge, the live rule apart from the broad comparison (OP1544)', r.stdout.split('\n').filter(l => /would merge/.test(l)).join(' | '));
    // step 2: the tick reads the head commit's diff (gh api GET by SHA) and records the fingerprint
    ok(r.calls.some(c => c.cmd === 'gh' && c.argv[0] === 'api' && c.argv.includes(`repos/thaynes43/haynes-ops/commits/${fact(4477).head_sha}`)), 'the tick reads the head commit diff by SHA with gh api');
    ok(r.rec(4477).fingerprint === L.patchFingerprint(rebase.pairs[0].before.diff).fingerprint && r.rec(4477).fingerprint_basis === 'commit-diff', '#4477 record carries the fingerprint of the reviewed patch (byte-identical rebase)', String(r.rec(4477).fingerprint));
    ok(r.rec(4670).fingerprint === null && r.rec(4670).fingerprint_basis === 'unavailable' && blk(r, 4670) === '', 'a failed diff read records a null fingerprint and blocks nothing in step 2', `${r.rec(4670).fingerprint_basis} | ${blk(r, 4670)}`);
    ok(r.rec(4662).cluster_effect_wait?.waits_for === 'renovate-pin-after-next-push-to-main', 'the own-image record says it waits for the Renovate pin', JSON.stringify(r.rec(4662).cluster_effect_wait));
    ok(r.summary.verify?.built === true && r.summary.verify.evaluated.length === 0 && /upgrade-night dryrun: verifier: 0 judged/.test(r.stderr), 'story 553: the verifier runs in the tick and logs its line; nothing to judge with no history yet', JSON.stringify(r.summary.verify).slice(0, 300));
  });
  // story 553: a practice verdict through the real tick. The history holds a Renovate merge
  // made after the verifier was installed: the tick judges it, writes the verdict to
  // upgrade-lane-state (data.verify, data.verify_table), and its writes are exactly the lock
  // and the state: nothing to the history, no GitHub write, the merge verdict as before.
  await part(1, 'a practice verdict (story 553)', async () => {
    const H = await import(join(RES, 'upgrade-history.mjs'));
    const w = baseWorld([4477, 4670, 4708, 4376, 4662]);
    const first = await tick(w);
    const MC = '7'.repeat(40), ITEM = 'renovate-pr:' + 'ab'.repeat(12);
    const hist = JSON.parse(readFileSync(historyFile, 'utf8'));
    const ev = H.makeEvent({ item_id: ITEM, type: 'merged', from: null, to: 'merged_unverified', at: '2026-11-02T06:00:00.000Z', actor: { kind: 'renovate', login: 'renovate[bot]' }, recorded_by: 'backfill', recorded_at: '2026-11-02T06:30:00.000Z', attempt: 1, carrier: { repo: 'thaynes43/haynes-ops', pr: 4001 }, evidence: { merge_commit: MC } });
    hist.data.events += JSON.stringify(H.pack(ev)) + '\n';
    hist.data.items = JSON.stringify({ ...JSON.parse(hist.data.items), [ITEM]: { name: 'ghcr.io/example/app4001', from: '1.0.0', to: '1.1.0', type: 'minor', pr: 4001 } });
    writeFileSync(historyFile, JSON.stringify(hist));
    const histBefore = readFileSync(historyFile, 'utf8');
    const w2 = { ...w, mainNewest: { 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-verify.mjs': [{ sha: '6'.repeat(40), at: '2026-11-02T05:00:00Z' }] }, commitFiles: { [MC]: { sha: MC, files: [{ filename: 'kubernetes/main/apps/x/app4001/app/helmrelease.yaml' }] } } };
    const r = await tick(w2, {}, ['--write-state'], { keepGh: true });
    const vw = r.writes.find(x => x.cmd === 'kubectl' && x.argv.includes('--field-manager=upgrade-night-verify'));
    const vm = (() => { try { return JSON.parse(vw?.stdin || '{}'); } catch { return {}; } })();
    const v = JSON.parse(vm.data?.verify || '{}');
    ok(r.status === 0 && r.summary.verify?.evaluated?.join() === '4001' && r.summary.verify.since === '2026-11-02T05:00:00.000Z' && v.schema === 'haynes.upgrade-verify/v1' && v.items?.[ITEM]?.pr === 4001 && v.items[ITEM].practice === true && /^#4001 /.test(vm.data?.verify_table || '')
      && vm.metadata?.name === 'upgrade-lane-state' && vm.metadata?.namespace === 'upgrade-agent' && Object.keys(vm.data).sort().join() === 'verify,verify_table' && !Object.keys(r.m.data || {}).some(k => /^verify/.test(k)),
      'story 553 (L3): the verdict goes to data.verify and data.verify_table on upgrade-lane-state under their own field manager; the tick\'s own apply carries neither', `${JSON.stringify(r.summary.verify).slice(0, 400)}`);
    ok(v.items?.[ITEM]?.verdict === 'not-yet' && r.summary.verify.verdicts['not-yet'].join() === '4001' && /does not contain 77777777 yet/.test(v.items[ITEM].facts.find(f => f.fact === 'source')?.detail), 'story 553: a merge Flux\'s source does not contain (GitHub\'s compare reads behind) is not yet, never a pass', v.items?.[ITEM]?.why);
    ok(JSON.stringify(r.writes.map(x => `${x.cmd} ${x.argv[0]} ${x.argv[2] || ''}`)) === JSON.stringify(['kubectl create -', 'kubectl replace -', 'kubectl apply --field-manager=upgrade-night', 'kubectl apply --field-manager=upgrade-night-summary', 'kubectl apply --field-manager=upgrade-night-summary', 'kubectl apply --field-manager=upgrade-night-verify']) && isSsa(r.writes[2]) && readFileSync(historyFile, 'utf8') === histBefore && r.ghWrites.length === 0 && r.merges.length === 0,
      'story 553: the practice verdict writes nothing but the state: the lock taken and released, the tick\'s apply, the morning summary (story 554), then the verifier\'s memory last (after the PR-write phase); the history unchanged; no GitHub write', JSON.stringify(r.writes.map(x => [x.cmd, ...x.argv.slice(0, 3)])));
    ok(r.summary.merge_step?.verdict === first.summary.merge_step?.verdict && r.summary.merge_step?.pr === first.summary.merge_step?.pr && JSON.stringify(r.recs.map(x => [x.pr, x.lane, x.class])) === JSON.stringify(first.recs.map(x => [x.pr, x.lane, x.class])), 'story 553: the merge verdict and the records are the same as without the practice item');
    const again = await tick({ ...w2, k8s: { ...w2.k8s, 'configmaps@upgrade-agent': { items: [...(w2.k8s['configmaps@upgrade-agent'] ?? w2.k8s.configmaps).items.filter(c => c.metadata.name !== 'upgrade-lane-state'), { metadata: { name: 'upgrade-lane-state', resourceVersion: '8' }, data: { verify: vm.data?.verify } }] } } }, {}, ['--write-state'], { keepGh: true });
    ok(again.summary.verify?.since === '2026-11-02T05:00:00.000Z' && !again.calls.some(c => c.argv.some(a => /night-verify\.mjs/.test(decodeURIComponent(a)))), 'story 553: the next tick keeps the install time from data.verify (no second read)', JSON.stringify(again.summary.verify).slice(0, 300));
    // L3: a verifier that yields no memory (here an invalid night.verify) writes nothing, so the last memory stays
    const badRules = join(tmp, 'rules-bad-verify.json');
    writeFileSync(badRules, JSON.stringify({ ...rules, night: { ...rules.night, verify: { ...rules.night.verify, max_items_per_tick: 0 } } }));
    const kept = await tick(w2, { UPGRADE_RULES: badRules }, ['--write-state'], { keepGh: true });
    ok(kept.status === 0 && /night\.verify in upgrade-rules\.json is invalid/.test(kept.summary.verify?.why_not || '') && !kept.writes.some(x => x.argv.includes('--field-manager=upgrade-night-verify')) && isSsa(kept.writes.filter(x => !x.argv.includes('--field-manager=upgrade-night-summary')).at(-1)) && !Object.keys(kept.m.data || {}).some(k => /^verify/.test(k)),
      'story 553 (L3): a verifier that keeps its memory makes no verify write, and the tick\'s apply never carries data.verify (so the error record cannot delete it either)', JSON.stringify(kept.writes.map(x => x.argv.slice(0, 3))));
  });
  // story 593: the history through the real tick. A failed or conflicting history write is
  // logged and recorded, changes no verdict, leaves the lock released and the state written;
  // the same tick again writes nothing; a merge by Renovate the next night is recorded once.
  await part(1, 'the history (story 593)', async () => {
    const nums = [4477, 4670, 4708, 4376, 4662];
    const good = await tick(baseWorld(nums));
    const verdictOf = r => JSON.stringify({ ...r.summary.merge_step, facts: undefined });
    for (const [name, extra, outcome, line] of [['a refused write', { failHistory: true }, 'failed', /ERROR upgrade-night dryrun: HISTORY NOT WRITTEN: FAILED: 5 events derived \(observed 5\), none written; the empty history could not be created \(refused by the API server \(Forbidden\)\)/],
      ['an overlapping writer', { historyConflict: true }, 'conflict', /ERROR upgrade-night dryrun: HISTORY NOT WRITTEN: CONFLICT: 5 events derived \(observed 5\), none written; another writer changed upgrade-ledger after this tick read it/]]) {
      const r = await tick({ ...baseWorld(nums), ...extra });
      const h = r.summary.history || {};
      ok(r.status === 0 && h.written === false && h.write === outcome && h.events === 0 && h.derived === 5 && line.test(r.stderr), `story 593: ${name}: the tick logs HISTORY NOT WRITTEN and records it in summary.history, and exits 0`, `exit ${r.status} ${JSON.stringify(h).slice(0, 300)} | ${r.stderr.split('\n').filter(l => /HISTORY|history:/.test(l)).join(' | ')}`);
      ok(r.writes.some(isSsa) && r.m.metadata?.name === 'upgrade-lane-state' && r.summary.change_lock?.outcome === 'taken-and-released' && r.lock?.data?.holder === '' && verdictOf(r) === verdictOf(good) && r.summary.would_merge_broad?.pr === good.summary.would_merge_broad?.pr,
        `story 593: ${name}: the state is still written, the lock is released and the merge verdict is unchanged`, `${r.summary.change_lock?.outcome} ${verdictOf(r).slice(0, 200)}`);
      ok(!/raw/.test(JSON.stringify(h)) && !JSON.stringify(r.m.data || {}).includes('Error from server') && /HISTORY NOT WRITTEN: .*\(Error from server/.test(r.stderr), `story 593: ${name}: kubectl's own text goes to the Job log, not to the state`);
    }
    // the same tick run twice: the second writes nothing to the history
    const t1 = await tick(baseWorld(nums));
    const t2 = await tick(baseWorld(nums), {}, ['--write-state'], { keepGh: true });
    const hApplies = r => r.writes.filter(w => /^--field-manager=upgrade-night-history/.test(w.argv[2] || ''));
    ok(hApplies(t1).length === 3 && hApplies(t2).length === 0 && t2.summary.history?.write === 'not-needed' && t2.summary.history.events === 0 && /history: NOT-NEEDED: 0 events derived, none written; nothing new this tick/.test(t2.stderr),
      'story 593: the same tick run twice writes the history once; the second run writes nothing', `${hApplies(t1).length} then ${hApplies(t2).length}: ${JSON.stringify(t2.summary.history).slice(0, 300)}`);
    // the next night: #4477 left the open list, merged by Renovate's auto-merge; #4670 closed
    const w3 = baseWorld([4708, 4376, 4662]);
    // the merged list carries what the lane's route names the item by (body, labels, files)
    const g4477 = toGh(fact(4477));
    w3.mergedList = [{ number: 4477, title: g4477.title, author: { login: 'app/renovate' }, mergedAt: '2026-11-02T06:58:00Z', mergedBy: { login: 'app/renovate' }, labels: g4477.labels, body: g4477.body, files: g4477.files, mergeCommit: { oid: 'c'.repeat(40) }, headRefOid: fact(4477).head_sha }];
    w3.prs['4670'] = { ...w3.prs['4670'], state: 'CLOSED' };
    // M3: who closed #4670 cannot be read this tick: no event for it
    const t3u = await tick(w3, {}, ['--write-state'], { keepGh: true });
    ok(t3u.status === 0 && t3u.summary.history?.by_type?.closed === undefined && (t3u.summary.history?.notes?.unread || []).some(x => x.pr === 4670 && /who closed it could not be read/.test(x.why)), 'story 593 (M3): a PR closed by someone the tick could not read writes no event (never the lane as the closer)', JSON.stringify(t3u.summary.history?.notes));
    w3.issues = { 4670: { number: 4670, state: 'closed', closed_by: { login: 'renovate[bot]', type: 'Bot' } } };
    const t3 = await tick(w3, {}, ['--write-state'], { keepGh: true });
    const evs = (() => { try { return JSON.parse(readFileSync(historyFile, 'utf8')).data.events.trim().split('\n').map(JSON.parse); } catch { return []; } })();
    const mergedEv = evs.filter(e => e.type === 'merged' && e.carrier?.pr === 4477);
    ok(t3.status === 0 && mergedEv.length === 1 && mergedEv[0].from === 'needed' && mergedEv[0].actor.kind === 'renovate' && mergedEv[0].recorded_by === 'lane' && mergedEv[0].evidence.merge_commit === 'c'.repeat(40) && t3u.summary.history?.by_type?.merged === 1 && t3.summary.history?.by_type?.merged === undefined,
      'story 593: the next tick records #4477 merged by Renovate once (and the tick after that not again), from the state the lane last saw', `${JSON.stringify(mergedEv)} ${JSON.stringify(t3.summary.history?.by_type)}`);
    const closedEv = evs.filter(e => e.type === 'closed' && e.carrier?.pr === 4670);
    ok(closedEv.length === 1 && closedEv[0].to === 'closed' && closedEv[0].actor.kind === 'renovate' && closedEv[0].actor.login === 'renovate[bot]' && /closed without a merge by renovate\[bot\]/.test(closedEv[0].reason) && t3.summary.history?.by_type?.closed === 1,
      'story 593: and, once its closer reads, #4670 closed without a merge by Renovate, once', JSON.stringify(closedEv));
    ok(mergedEv[0]?.item_id === JSON.parse(readFileSync(historyFile, 'utf8')).data.events.trim().split('\n').map(JSON.parse).find(e => e.type === 'observed' && e.carrier?.pr === 4477)?.item_id, 'story 593 (H2): the merge is on the item the lane observed for #4477 (the same id by the lane\'s route)');
    ok(t3.calls.some(c => c.cmd === 'gh' && c.argv[1] === 'view' && c.argv[2] === '4670') && !t3.calls.some(c => c.cmd === 'gh' && c.argv[1] === 'view' && c.argv[2] === '4477' && c.argv.join(' ').includes('mergedAt')),
      'story 593: a PR that left the open list is read once for its fate, unless the merged list already names it');
    const t4 = await tick(w3, {}, ['--write-state'], { keepGh: true });
    ok(hApplies(t4).length === 0 && t4.summary.history?.events === 0, 'story 593: and a tick after that writes nothing again', JSON.stringify(t4.summary.history).slice(0, 300));
    // review of 168b2786: a tick that read the history absent while another writer created
    // and filled it: its empty create (a server-side apply) meets that writer's events, and
    // it writes nothing rather than overwrite them
    const before = readFileSync(historyFile, 'utf8');
    const t5 = await tick({ ...w3, historyHiddenOnRead: true, markerHiddenOnRead: true }, {}, ['--write-state'], { keepGh: true });
    ok(hApplies(t5).length === 1 && hApplies(t5)[0].argv[2] === '--field-manager=upgrade-night-history-init' && t5.summary.history?.write === 'conflict' && readFileSync(historyFile, 'utf8') === before && /HISTORY NOT WRITTEN: CONFLICT: .*another writer created upgrade-ledger with events after this tick read it absent/.test(t5.stderr),
      'story 593: a second first writer meets the events of the first and writes nothing', `${hApplies(t5).map(x => x.argv[2]).join(',')} ${JSON.stringify(t5.summary.history?.why_not)}`);
    // M5: the history is gone while its marker stays: nothing is written, every tick says so,
    // and the rest of the tick runs
    const t6 = await tick({ ...w3, historyHiddenOnRead: true }, {}, ['--write-state'], { keepGh: true });
    ok(t6.status === 0 && hApplies(t6).length === 0 && t6.summary.history?.write === 'stuck' && /ERROR upgrade-night dryrun: HISTORY NOT WRITTEN: STUCK: .*the history was lost: upgrade-ledger-marker says a history exists .* a person restores upgrade-ledger or deletes upgrade-ledger-marker/.test(t6.stderr) && t6.writes.some(isSsa),
      'story 593 (M5): a lost history with its marker left writes nothing, logs an ERROR naming both ways out, and the tick still writes its state', `${t6.summary.history?.write} ${t6.stderr.split('\n').filter(l => /HISTORY/.test(l)).join(' | ').slice(0, 400)}`);
    // L1: a history that cannot be read is an ERROR every tick, not an info line
    writeFileSync(historyFile, JSON.stringify({ metadata: { name: 'upgrade-ledger', resourceVersion: '900' }, data: { meta: '{"schema":"haynes.upgrade-ledger/v1"}', items: '{}', events: 'not json\n' } }));
    const t7 = await tick(w3, {}, ['--write-state'], { keepGh: true });
    ok(hApplies(t7).length === 0 && t7.summary.history?.write === 'stuck' && /ERROR upgrade-night dryrun: HISTORY NOT WRITTEN: STUCK: .*data\.events line 1/.test(t7.stderr), 'story 593 (L1): an unreadable history is an ERROR line and a summary field, and is not overwritten', t7.stderr.split('\n').filter(l => /HISTORY|history:/.test(l)).join(' | ').slice(0, 300));
    // the scan failed: the backfill is not marked done, and the next tick backfills
    const t8 = await tick({ ...baseWorld(nums), failMergedList: true });
    ok(t8.summary.history?.backfill?.state === 'not yet' && !JSON.parse(readFileSync(historyFile, 'utf8')).data.meta.includes('"window"'), 'story 593: an unreadable merged list leaves the backfill not done (no marker in meta)', JSON.stringify(t8.summary.history?.backfill));
  });
  // every failed read is a named blocker, and nothing is picked
  // Story 755: no pods are needed to prove durable state, at any replica count.
  await part(1, 'durable state without pods (story 755)', async () => {
    for (const kind of ['Deployment', 'StatefulSet']) for (const replica of [0, 3]) for (const claim of ['persistentVolumeClaim', 'ephemeral', 'volumeClaimTemplates']) {
      const w = baseWorld([4477]), c = structuredClone(controllers755[kind]); c.spec.replicas = replica;
      c.status = { ...c.status, replicas: replica, updatedReplicas: replica, readyReplicas: replica, availableReplicas: replica };
      if (claim === 'volumeClaimTemplates') c.spec.volumeClaimTemplates = [{ metadata: { name: 'data' }, spec: {} }];
      else c.spec.template.spec.volumes = [{ name: 'data', [claim]: claim === 'persistentVolumeClaim' ? { claimName: 'data' } : { volumeClaimTemplate: { spec: {} } } }];
      w.k8s[`${M.CONTROLLERS[kind]}.apps`].items = [c];
      const r = await tick(w);
      ok(r.summary.would_merge_broad === null && r.rec(4477).backup.stateful && /backup-unmatched: media\/plex-hw-canary/.test(blk(r, 4477)), `755 state: ${kind} replicas=${replica} ${claim}, no source -> stateful, backup-unmatched`, blk(r, 4477));
    }
    {
      const w = baseWorld([4477]);
      w.k8s.persistentvolumeclaims.items = [{ metadata: { namespace: 'media', name: 'kept-data', labels: { 'kustomize.toolkit.fluxcd.io/name': 'plex-hw-canary', 'kustomize.toolkit.fluxcd.io/namespace': 'media' } } }];
      const r = await tick(w);
      ok(r.rec(4477).backup.stateful && /backup-unmatched:.*PVC kept-data/.test(blk(r, 4477)), '755 state: a retained owned PVC with no controller or pod blocks', blk(r, 4477));
      w.k8s.persistentvolumeclaims.items[0].metadata.labels['kustomize.toolkit.fluxcd.io/name'] = 'other';
      const r2 = await tick(w);
      ok(blk(r2, 4477) === '', '755 state: another app\'s PVC in the namespace does not block', blk(r2, 4477));
    }
  });

  // Backups inside the window through the real tick, with fake Kubernetes only.
  await part(1, 'backups inside the window', async () => {
    const w = baseWorld([4670]);
    const source = w.k8s['replicationsources.volsync.backube'].items[0];
    source.spec.trigger.schedule = '0 2 * * *';
    source.status.lastSyncTime = '2026-11-01T07:00:51Z'; source.status.nextSyncTime = '2026-11-02T07:00:00Z';
    const before = await tick(w, { FAKE_NOW: '2026-11-02T06:45:00Z' });
    ok(before.summary.would_merge_broad === null && /backup-due-in-window: database\/mosquitto-aws runs at 02:00/.test(blk(before, 4670)), "755 tick: at 01:45 yesterday's backup cannot clear a 02:00 source", blk(before, 4670));
    source.status.lastSyncTime = '2026-11-02T07:00:51Z'; source.status.nextSyncTime = '2026-11-03T07:00:00Z';
    const after = await tick(w, { FAKE_NOW: '2026-11-02T07:01:00Z' });
    ok(after.summary.would_merge_broad?.pr === 4670 && blk(after, 4670) === '', '755 tick: target passes after its scheduled run completes', blk(after, 4670));
    source.spec.trigger.schedule = 'unreadable';
    const unknown = await tick(w, { FAKE_NOW: '2026-11-02T07:01:00Z' });
    ok(unknown.summary.would_merge_broad === null && /unreadable: backup schedule for database\/mosquitto-aws/.test(blk(unknown, 4670)), '755 tick: unreadable schedule fails closed with the fixed unreadable prefix', blk(unknown, 4670));
    const reads = after.calls.filter(c => c.cmd === 'kubectl' && /^(deployments|statefulsets|daemonsets)\.apps$/.test(c.argv[1]));
    ok(reads.length <= 6 && reads.every(c => c.argv.includes('-A')), '755 tick: state and verifier share the initial controller read; only merge preflight refreshes it', JSON.stringify(reads));
  });

  await part(1, 'each failed read of the cluster', async () => {
    const failCases = [
      ['kustomizations.kustomize.toolkit.fluxcd.io', 'FAIL', 'unreadable: kustomizations'],
      ['helmreleases.helm.toolkit.fluxcd.io', 'FAIL', 'unreadable: helmreleases'],
      ['deployments.apps', 'FAIL', 'unreadable: deployments in media'], ['statefulsets.apps', 'FAIL', 'unreadable: statefulsets in media'], ['persistentvolumeclaims@media', 'FAIL', 'unreadable: persistentvolumeclaims in media'], ['replicationsources.volsync.backube', 'FAIL', 'unreadable: replicationsources'],
      ['replicationsources.volsync.backube', 'GARBAGE', 'unreadable: replicationsources'], ['backups.postgresql.cnpg.io', 'FAIL', 'unreadable: CNPG backups'],
      ['scheduledbackups.postgresql.cnpg.io', 'FAIL', 'unreadable: CNPG scheduledbackups'], ['pods', 'FAIL', 'unreadable: pods/cronjobs'],
      ['cronjobs', 'GARBAGE', 'unreadable: pods/cronjobs'], ['cephclusters.ceph.rook.io', 'FAIL', 'unreadable: cephclusters'],
    ];
    for (const [res, how, want] of failCases) {
      const w = baseWorld(res.endsWith('@media') ? [4477] : [4477, 4670]); w.k8s[res] = how; if (res === 'pods') w.k8s['pods@database'] = how;
      const r = await tick(w);
      ok(r.status === 0 && r.summary.would_merge_broad === null && blk(r, 4477).includes(want), `${res} ${how} -> nothing picked, blocker "${want}"`, `exit ${r.status} pick=${JSON.stringify(r.summary.would_merge_broad)} #4477: ${blk(r, 4477)}`);
    }
  });
  await part(1, 'missing work orders (OP754)', async () => {
    const missingOrders = await tick({ ...baseWorld([4477]), configMapsListTimeout: true });
    ok(missingOrders.status === 0 && missingOrders.summary.would_merge_broad === null && missingOrders.ghWrites.length === 0 &&
      blk(missingOrders, 4477).includes('unreadable: configmaps in upgrade-agent (work orders, pause)'),
    'OP754: reading the named control after a list error cannot stand in for the missing work orders', blk(missingOrders, 4477));
  });
  await part(1, 'Prometheus down, critical alerts', async () => {
    prom = { code: 500, body: {} };
    const r = await tick(baseWorld([4477, 4670]));
    ok(r.summary.would_merge_broad === null && blk(r, 4477).includes('unreadable: critical alerts'), 'Prometheus down -> blocker "unreadable: critical alerts"', blk(r, 4477));
    prom = { code: 200, body: { status: 'success', data: { result: [{ metric: { alertname: 'X', namespace: 'media' } }] } } };
    const r2 = await tick(baseWorld([4477, 4670]));
    ok(blk(r2, 4477).includes('critical alert firing in media') && blk(r2, 4670) === '', 'a critical alert blocks only the target in its namespace', `${blk(r2, 4477)} || ${blk(r2, 4670)}`);
    // a Flux failure of mosquitto's dependency volsync-system/volsync blocks #4670 only
    prom = { code: 200, body: { status: 'success', data: { result: [{ metric: { alertname: 'FluxReconciliationFailure', customresource_kind: 'Kustomization', exported_namespace: 'volsync-system', name: 'volsync' } }] } } };
    const r3 = await tick(baseWorld([4477, 4670]));
    ok(/critical alert firing in volsync-system: FluxReconciliationFailure \(Kustomization volsync-system\/volsync\) belongs to volsync-system\/volsync, in the target's dependsOn chain/.test(blk(r3, 4670)) && blk(r3, 4477) === '', "tick: an alert on a dependency in another namespace blocks the dependent target only", `${blk(r3, 4670)} || ${blk(r3, 4477)}`);
    prom = { code: 200, body: { status: 'success', data: { result: [] } } };
  });
  await part(1, 'work orders', async () => {
    const w = baseWorld([4477]); w.k8s.configmaps.items[0].data['wo-2'] = '{bad';
    const r = await tick(w);
    ok(r.summary.would_merge_broad === null && blk(r, 4477).includes('unreadable: work order wo-2'), 'an unparseable work order is a blocker', blk(r, 4477));
    const w2 = baseWorld([4477]); w2.k8s.configmaps.items[0].data['wo-3'] = JSON.stringify({ status: 'claimed' });
    const listed = new Date().toISOString();
    w2.k8s.configmaps.items.push({ metadata: { name: 'unifi-inventory' }, data: { observed_at: listed, 'last-run.json': JSON.stringify({ outcome: 'SKIP', at: listed, live: false }),
      'inventory.json': JSON.stringify([{ name: 'AP', online: true, firmwareUpdatable: true, firstSeen: '2026-10-01T08:15:00.000Z' }]) } });
    const held = await tick(w2);
    ok(blk(held, 4477).includes('work order claimed: wo-3'), 'a claimed work order is a blocker');
    const delivery = held.writes
      .filter(w => w.cmd === 'kubectl' && w.argv.includes('--field-manager=upgrade-night-summary'))
      .map(w => JSON.parse(w.stdin))
      .find(m => m.metadata?.name === 'upgrade-orphan-report');
    ok(delivery?.data.morning_text.includes('Work order hold in 1/1 merge-window runs (last: wo-3, 1 Lane A PR)'), 'the tick passes observed work orders to morning delivery');
    ok(/\nUniFi: 1 update waits, oldest \d+ days \(practice mode\)/.test(delivery?.data.morning_text), 'OP1606: the tick passes the UniFi list it already read to morning delivery', delivery?.data.morning_text);
  });
  await part(1, 'held work orders in the summary', async () => {
    const summaryCopies = ({ writes }) => writes
      .filter(w => w.cmd === 'kubectl' && w.argv.includes('--field-manager=upgrade-night-summary'))
      .map(w => JSON.parse(w.stdin));
    const heldWorld = baseWorld([4477]);
    heldWorld.k8s.configmaps.items[0].data['wo-4477'] = JSON.stringify({ status: 'claimed' });
    const held = await tick(heldWorld, { FAKE_NOW: '2026-12-02T09:45:00Z' });
    const prior = summaryCopies(held);
    const priorMorning = prior.find(m => m.metadata.name === 'upgrade-lane-state')?.data.morning;
    const priorDelivery = prior.find(m => m.metadata.name === 'upgrade-orphan-report')?.data;
    const hold = 'Work order hold in 1/1 merge-window runs (last: wo-4477, 1 Lane A PR)';
    ok(held.status === 0 && held.summary.window.open && held.summary.morning?.finished === false
      && priorDelivery?.morning_last_tick === '04:45' && priorDelivery.morning_text.includes(hold),
    '04:45 in-window tick publishes the claimed work order hold');

    const finalWorld = baseWorld([4477]);
    finalWorld.k8s.configmaps.items.push(...prior);
    finalWorld.configMapsListTimeout = true;
    const final = await tick(finalWorld, { FAKE_NOW: '2026-12-02T10:45:00Z' });
    ok(final.status === 0 && final.writes.some(isSsa) && final.summary.window.open === false
      && final.summary.morning?.error?.includes('prior morning summary'),
    '05:45 tick reports the unreadable prior summary and successfully applies the regular tick state');
    const stored = new Map([...prior, ...summaryCopies(final)].map(m => [m.metadata.name, m.data]));
    ok(stored.get('upgrade-orphan-report')?.morning_text.includes(hold)
      && stored.get('upgrade-orphan-report')?.morning_last_tick === '04:45'
      && stored.get('upgrade-lane-state')?.morning === priorMorning,
    '05:45 LIST timeout preserves the held summary and its delivery copy');
  });
  // backup-unmatched, label match, scoped baseline through the real tick
  await part(1, 'a backup that is not its own, the scoped baseline', async () => {
    const w = baseWorld([4477, 4670]); const rsI = w.k8s['replicationsources.volsync.backube'].items[0];
    rsI.metadata.name = 'mqtt-backup'; rsI.metadata.labels = flux('someone-else', 'database');
    const r = await tick(w);
    ok(blk(r, 4670).includes('backup-unmatched: database/mosquitto') && blk(r, 4477) === '' && r.summary.would_merge_broad?.pr === 4477, 'stateful target whose ReplicationSource is not its own -> backup-unmatched; the leaf is picked', blk(r, 4670));
    const w2 = baseWorld([4670]); w2.k8s['replicationsources.volsync.backube'].items[0].metadata.name = 'mqtt-backup';
    ok(blk(await tick(w2), 4670) === '', 'a ReplicationSource under another name but applied by the Kustomization is matched');
    const w3 = baseWorld([4670]); w3.k8s['replicationsources.volsync.backube'].items[0].status.lastSyncTime = '2026-10-31T05:00:51Z';
    ok(blk(await tick(w3), 4670).includes('backup not fresh: database/mosquitto-aws'), 'a stale ReplicationSource is a blocker');
    const w4 = baseWorld([4670]); w4.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items[3].status = ready(false);
    ok(blk(await tick(w4), 4670).includes('Flux NotReady in scope: Kustomization volsync-system/volsync'), 'a NotReady dependency blocks through the tick');
    const w5 = baseWorld([4477]); w5.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items.splice(1, 1);
    ok(blk(await tick(w5), 4477).includes('target-unmapped: no Kustomization applies kubernetes/main/apps/media/plex-hw-canary'), 'a target no Kustomization applies is a blocker');
  });
  // OP550 through the real tick, with the objects and alerts of the night of 2026-11-10
  const nightWorld = nums => {
    const w = baseWorld(nums);
    const ksl = w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items;
    for (const k of gx.kustomizations) if (!ksl.some(x => x.metadata.name === k.metadata.name && x.metadata.namespace === k.metadata.namespace)) ksl.push(k);
    // story 551: the gates fixture lists only the objects R5 reads; the settle gate also reads
    // each Kustomization of a target's dependsOn chain (and fails closed on a missing one), so
    // the chain objects the fixture leaves out are added here as settled
    for (const k of [...ksl]) for (const d of k.spec?.dependsOn || []) {
      const ns = d.namespace || k.metadata.namespace;
      if (!ksl.some(x => x.metadata.name === d.name && x.metadata.namespace === ns)) ksl.push({ metadata: { namespace: ns, name: d.name }, spec: { path: `./kubernetes/main/apps/${ns}/${d.name}/app` }, status: { conditions: [{ type: 'Ready', status: 'True' }] } });
    }
    w.k8s['helmreleases.helm.toolkit.fluxcd.io'].items.push(...gx.helmreleases);
    for (const [ns, v] of Object.entries(gx.namespaces)) for (const [kind, items] of Object.entries(v)) w.k8s[`${kind}@${ns}`] = { items };
    return w;
  };
  await part(1, 'critical alerts by workload (R5, OP550)', async () => {
    // R5: the recyclarr alert no longer holds #4477; PVEVMNotOnboot does not hold #4710
    prom = { code: 200, body: { status: 'success', data: { result: gx.alerts_20261110T0630Z.map(metric => ({ metric })) } } };
    const r = await tick(nightWorld([4477]));
    ok(r.rec(4477).lane === 'LANE-A' && !/critical alert/.test(blk(r, 4477)) && r.summary.would_merge_broad?.pr === 4477, "tick: #4477 is not blocked by recyclarr's MediaAutomationJobFailed", blk(r, 4477));
    ok((r.rec(4477).gates.alerts_not_blocking?.unrelated || []).some(u => /MediaAutomationJobFailed \(job_name=recyclarr-29903670\) belongs to media\/recyclarr/.test(u)), 'tick: the record lists the alert as not blocking, with its owner', JSON.stringify(r.rec(4477).gates.alerts_not_blocking));
    ok((r.summary.baseline?.critical_alerts || []).some(a => a === 'MediaAutomationJobFailed @ media job_name=recyclarr-29903670') && r.summary.baseline.critical_alerts.some(a => a === 'FluxReconciliationFailure @ dev-env-system'), 'tick: summary.baseline.critical_alerts names each alert, its namespace and subject', JSON.stringify(r.summary.baseline?.critical_alerts));
    ok(r.calls.some(c => c.cmd === 'kubectl' && c.argv[1] === 'jobs' && c.argv.includes('media')), 'tick: Jobs of the target namespace are read (kubectl get, a read)');
    const w2 = nightWorld([4710]);
    const v10 = w2.prs[4710];
    v10.labels = v10.labels.filter(l => l.name !== 'type/major').concat([{ name: 'type/minor' }]);
    v10.title = v10.title.replace('!:', ':');
    v10.body = v10.body.replace('| major |', '| minor |');
    const r2 = await tick(w2);
    ok(r2.rec(4710).lane === 'LANE-A' && !/critical alert/.test(blk(r2, 4710)), 'tick: #4710 (as if approved, so lane A) is not blocked by PVEVMNotOnboot', `${r2.rec(4710).lane}/${r2.rec(4710).class}: ${blk(r2, 4710)}`);
    // fail closed through the tick: the recyclarr Job unreadable
    const w3 = nightWorld([4477]); w3.k8s['jobs@media'] = 'FAIL';
    ok(/MediaAutomationJobFailed \(job_name=recyclarr-29903670\) cannot be traced/.test(blk(await tick(w3), 4477)), 'tick: Jobs unreadable -> the job_name alert blocks (fail closed)');
    prom = { code: 200, body: { status: 'success', data: { result: [] } } };
  });
  await part(1, 'checks older than main (R7)', async () => {
    // R7: #4334's old head, checked 2026-11-08T04:27Z, after #4372 changed scripts/comfyui/Dockerfile on main
    const old = { ...fact(4334), head_committed_at: gx.pr4334_old_head.committed_at };
    const w = baseWorld([4334]); w.prs[4334] = toGh(old); w.mainCommits = gx.main_commits_20261110T0010Z;
    const r = await tick(w);
    ok(/checks predate main: scripts\/comfyui\/Dockerfile changed by a5ccd7c2 at 2026-11-10T00:00:50Z, after the head's checks \(2026-11-08T04:27:45\.000Z\); needs a Renovate rebase first/.test(blk(r, 4334)) && r.summary.would_merge_broad === null, "tick: #4334's old head reads stale (main changed one of its files after its checks)", blk(r, 4334));
    ok((r.rec(4334).checks?.main_newer || []).length === 1 && r.rec(4334).checks.reference_time === '2026-11-08T04:27:45.000Z', 'tick: the record carries checks.main_newer and checks.reference_time', JSON.stringify(r.rec(4334).checks));
    ok(r.calls.some(c => c.cmd === 'gh' && c.argv[0] === 'api' && c.argv.includes(`repos/thaynes43/haynes-ops/commits?sha=main&path=${encodeURIComponent('scripts/comfyui/Dockerfile')}&since=${encodeURIComponent('2026-11-08T04:27:45.000Z')}&per_page=10`)), 'tick: main is read per file with gh api GET commits?sha=main&path&since');
    const w2 = baseWorld([4334]); w2.prs[4334] = toGh(gx.prs[4334]); w2.mainCommits = gx.main_commits_20261110T0010Z;
    const r2 = await tick(w2);
    ok(blk(r2, 4334) === '' && r2.summary.would_merge_broad?.pr === 4334, "tick: #4334's rebased head (2417f4fa, after #4372) is not stale", blk(r2, 4334));
    const w3 = baseWorld([4334]); w3.prs[4334] = toGh(gx.prs[4334]); w3.mainCommits = { 'scripts/comfyui/Dockerfile': 'FAIL' };
    const r3 = await tick(w3);
    ok(/unreadable: main commits since the head's checks for scripts\/comfyui\/Dockerfile/.test(blk(r3, 4334)) && r3.summary.would_merge_broad === null, 'tick: a failed read of main blocks (fail closed)', blk(r3, 4334));
  });
  await part(1, 'a shared component and its targets (R8)', async () => {
    // R8: #4770 (the actions-runner pin in the shared arc/dind component) maps to its Kustomizations
    const w = nightWorld([4770]); w.prs[4770] = toGh(gx.prs[4770]);
    const r = await tick(w);
    const want = ['kubernetes/main/apps/arc-runners/demo-console/app', 'kubernetes/main/apps/arc-runners/haynes-swarm/app', 'kubernetes/main/apps/arc-runners/sigmaphiomicron-com/app', 'kubernetes/main/apps/arc-runners/sigoalumni-org/app', 'kubernetes/main/apps/arc-runners/sigo-alumni'];
    ok(r.rec(4770).lane === 'LANE-A' && want.every(t => r.rec(4770).targets.includes(t)) && !/target-unmapped/.test(blk(r, 4770)), 'tick: #4770 maps kubernetes/shared/components/arc/dind to the four runner pools that include it', `${r.rec(4770).lane} ${JSON.stringify(r.rec(4770).targets)} | ${blk(r, 4770)}`);
    ok(blk(r, 4770) === '' && r.summary.would_merge_broad?.pr === 4770, 'tick: with every gate green #4770 would be picked', blk(r, 4770));
    const wmiss = nightWorld([4770]); wmiss.prs[4770] = toGh(gx.prs[4770]);
    wmiss.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items = wmiss.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items.filter(k => !(k.metadata.namespace === 'arc-systems' && k.metadata.name === 'arc-controller'));
    ok(/settle gate: F2 Kustomization arc-systems\/arc-controller in the target's dependsOn chain or applying it does not exist/.test(blk(await tick(wmiss), 4770)), "tick: a Kustomization missing from the target's dependsOn chain fails closed (F2)");
    ok(r.rec(4770).via_components?.length === 4, 'tick: the record lists the component and its consumers (via_components)', JSON.stringify(r.rec(4770).via_components));
    // with no map entry the component path stays the target: target-unmapped (fail closed)
    const noMap = structuredClone(rules); noMap.shared_components.entries = noMap.shared_components.entries.filter(e => e.path !== 'kubernetes/shared/components/arc/dind');
    writeFileSync(join(tmp, 'rules-nomap.json'), JSON.stringify(noMap));
    const r2 = await tick(w, { UPGRADE_RULES: join(tmp, 'rules-nomap.json') });
    ok(blk(r2, 4770).includes('target-unmapped: no Kustomization applies kubernetes/shared/components/arc') && r2.summary.would_merge_broad === null, 'tick: a component missing from the map is target-unmapped (fail closed)', blk(r2, 4770));
  });
  await part(1, 'a ceph-csi chart (R10)', async () => {
    // R10: #4607 (ceph-csi-rbd) is lane B by rule, whatever the shepherd's vet said
    const r = await tick(baseWorld([4607]));
    ok(r.rec(4607).lane === 'LANE-B-AGENT' && r.rec(4607).rules.includes('ceph-csi-chart') && r.rec(4607).rules.includes('ceph-csi-apps'), 'tick: #4607 is LANE-B-AGENT by the ceph-csi rules', `${r.rec(4607).lane} ${JSON.stringify(r.rec(4607).rules)}`);
  });
  // ── story 752: the merge step and the change lock through the real tick ───────────
  await part(1, 'the merge step and the change lock (story 752)', async () => {
    const permRead = join(tmp, 'perm-read.json'), permWide = join(tmp, 'perm-wide.json');
    writeFileSync(permRead, '{"contents":"read","pull_requests":"read","checks":"read"}');
    writeFileSync(permWide, '{"contents":"write","pull_requests":"write","checks":"read","administration":"write"}');
    const head = PILOT_HEAD;
    const LIVE = PILOT_LIVE;
    const ms = r => r.summary.merge_step || {};
    const refs = r => [...(ms(r).pr_refusals || []), ...(ms(r).lane_refusals || [])].join(' | ');
    const lockOf = (data, rv = '41') => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'upgrade-change-lock', namespace: 'upgrade-agent', resourceVersion: rv }, data });

    // dry-run with a write token and the class allowlisted: still never reaches the merge call
    const d = await tick(baseWorld([4662]), { UPGRADE_NIGHT_LIVE_CLASSES: 'delayed-cluster-change', GH_TOKEN_PERMISSIONS_FILE: permWrite });
    ok(ms(d).verdict === 'would-merge' && ms(d).merge_call === 'not reached (dry-run)' && d.merges.length === 0, 'dry-run with a write token and the class allowlisted: verdict would-merge, and no gh pr merge call', `${ms(d).verdict} ${refs(d)} merges=${d.merges.length}`);
    ok(/token permissions: checks:read, contents:write, pull_requests:write .*; can merge/.test(d.stderr) && JSON.stringify(d.summary.token_permissions?.names) === JSON.stringify(['checks:read', 'contents:write', 'pull_requests:write']), 'each tick logs and records the permission names (never the token)');
    ok(d.merges.length === 0 && d.calls.filter(c => c.cmd === 'gh' && !L.isReadOnlyCommand(c.cmd, c.argv)).every(isPrWrite) && d.lock?.data?.holder === '', 'dry-run: every gh call is a read or a story-549 PR write (no merge), and the lock ends released', JSON.stringify(d.calls.filter(c => c.cmd === 'gh' && !L.isReadOnlyCommand(c.cmd, c.argv)).map(c => c.argv)));
    // the night as git ships it (ruling Q-548-02): a token that can merge, dryrun, an empty
    // allowlist. The verdict is refused for the class only, and no write reaches GitHub.
    const shipped = /GITHUB_BOT_TOKEN_PERMISSIONS: '([^']*)'/.exec(readFileSync(join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/helmrelease.yaml'), 'utf8').split('      upgrade-night:')[1])[1];
    const permShipped = join(tmp, 'perm-shipped.json'); writeFileSync(permShipped, shipped);
    const sh = await tick(baseWorld([4662]), { GH_TOKEN_PERMISSIONS_FILE: permShipped });
    ok(ms(sh).verdict === 'refused' && ms(sh).pr_ready === true && JSON.stringify(ms(sh).lane_refusals) === JSON.stringify(['class delayed-cluster-change is not in the live allowlist (UPGRADE_NIGHT_LIVE_CLASSES: empty)']) && sh.merges.length === 0 && sh.calls.filter(c => c.cmd === 'gh' && !L.isReadOnlyCommand(c.cmd, c.argv)).every(isPrWrite), "dry-run as git ships it (write token, empty allowlist): refused for the class only, every gh call a read or a story-549 PR write", refs(sh));
    ok(sh.ghWrites.length === 1 && sh.summary.pr_records?.created?.join() === '4662' && sh.summary.github_writes === 1, 'dry-run as git ships it: the tick writes the one record (story 549)', JSON.stringify(sh.summary.pr_records));
    ok(/upgrade-night dryrun: token permissions: checks:read, contents:write, pull_requests:write \(as requested by mint-token, \S+\); can merge/.test(sh.stderr) && !/ghs_|GH_TOKEN=/.test(sh.stderr + sh.stdout), 'the log names exactly checks:read, contents:write, pull_requests:write and never a token');
    ok(sh.summary.change_lock?.outcome === 'taken-and-released' && sh.rec(4662).last_attempt?.verdict === 'refused', 'and the lock is taken and released, the verdict recorded on the record');
    const dr = await tick(baseWorld([4662]), { GH_TOKEN_PERMISSIONS_FILE: permRead });
    ok(ms(dr).lane_refusals?.some(x => /the token cannot merge: minted with checks:read, contents:read, pull_requests:read/.test(x)) && /token permissions: checks:read, contents:read, pull_requests:read/.test(dr.stderr), "dry-run with a read-only token: the verdict and the log name it", refs(dr));

    // live, everything clean: one merge call pinned to the head, no bypass flag; the lock stays held
    const lv = await tick(pilotWorld(), LIVE);
    ok(lv.status === 0 && lv.merges.length === 1, 'live, clean: exactly one gh pr merge call', `exit ${lv.status} merges=${lv.merges.length} ${refs(lv)}`);
    ok(JSON.stringify(lv.merges[0]?.argv) === JSON.stringify(['pr', 'merge', String(PILOT_PR), '--repo', 'thaynes43/haynes-ops', '--squash', '--match-head-commit', head]), 'the merge call is a squash merge pinned to the head SHA', JSON.stringify(lv.merges[0]?.argv));
    ok(!lv.merges[0]?.argv.some(a => /^--(admin|auto|force|delete-branch)/.test(a)), 'the merge call carries no admin, auto, force or other flag');
    ok(ms(lv).verdict === 'merged' && ms(lv).merged?.merged === true && lv.summary.would_merge?.reason === 'LIVE: merge step merged', 'live: the verdict is merged, verified by a read', JSON.stringify(ms(lv)).slice(0, 400));
    ok(lv.evidence.length === 1 && lv.evidence[0].mode === 'live' && lv.evidence[0].would_merge === PILOT_PR && lv.evidence[0].merge_step?.verdict === 'merged' &&
      !('would_merge_broad' in lv.evidence[0]) && !('pilot_shadow' in lv.evidence[0]) && !('would_merge_broad' in lv.summary) && !('pilot_shadow' in lv.summary),
    'OP1544: a live tick logs one evidence line; live mode has no broad comparison and no shadow', JSON.stringify(lv.evidence));
    const cmIdx = lv.calls.findIndex(c => c.cmd === 'kubectl' && c.argv[0] === 'create'), mIdx = lv.calls.findIndex(c => c.cmd === 'gh' && c.argv[1] === 'merge');
    ok(cmIdx >= 0 && cmIdx < mIdx && lv.calls.slice(cmIdx, mIdx).some(c => c.cmd === 'gh' && c.argv[1] === 'view' && c.argv.join(' ').includes('mergeStateStatus')), 'live: the lock is taken before the merge step reads the PR, and both come before the merge');
    const chartRead = c => c.cmd === 'kubectl' &&
      JSON.stringify(c.argv) === JSON.stringify(['get', SOURCE_KIND, '-n', 'fixture', '--field-selector', 'metadata.name=app-template', '-o', 'json']);
    ok(lv.calls.filter(chartRead).length === 2 && lv.calls.slice(0, cmIdx).some(chartRead) && lv.calls.slice(cmIdx, mIdx).some(chartRead) &&
      lv.summary.pilot.leaf?.chartSource?.revision === chartRevision,
    'OP1246: the real-layout tick proves its inventory membership and the same source at selection and locked live preflight');
    ok(lv.lock?.data?.holder && lv.lock.data.phase === 'merged-awaiting-verification' && Date.parse(lv.lock.data.expires_at) - Date.parse(NOW) === 14400e3 && lv.summary.change_lock?.outcome === 'held after merge (merged-awaiting-verification)', 'after a live merge the lock stays held through verification with a 4h lease', JSON.stringify(lv.lock?.data));
    ok(lv.summary.owed_work?.built === true && lv.summary.owed_work?.paused === false, 'OP753: the verifier and revert phase are built for the unpaused tick');
    const doc = History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc;
    const reservedAt = lv.calls.findIndex(c => c.argv.includes('--field-manager=upgrade-night-history') && JSON.parse(JSON.parse(c.stdin).data.meta).pilot?.state === 'reserved');
    const pilotCandidate = Verify.candidatesOf(doc, { practice: false }).list.find(c => c.pr === PILOT_PR);
    const mergingAt = lv.calls.findIndex(c => c.argv[0] === 'replace' && JSON.parse(c.stdin).data.phase === 'merging');
    ok(reservedAt >= 0 && reservedAt < mergingAt && mergingAt < mIdx && lv.atMerge?.data.pilot_reservation_at === doc.meta.pilot?.at &&
      doc.meta.pilot?.state === 'merged' && pilotCandidate?.pilot?.app.key === 'internal_fixture-leaf' &&
      pilotCandidate.pilot.image.to.digest === NEW_DIGEST, 'OP1236: the exact leaf, Gatus check and pin are journaled before the call and recovered for verification');
    const replay = await tick({ ...pilotWorld(), historySeed: doc }, PILOT_LIVE);
    ok(replay.merges.length === 0 && replay.lockWrites.length === 0 && /already used/.test(replay.summary.why_none),
      'OP1236: durable replay blocks another attempt in the same local night with no lock present', JSON.stringify(replay.summary.pilot));

    // live refusals: each one leaves the merge call unmade and the lock released
    const refusedLive = async (name, world, extra, re, lockWritesWanted = 2) => {
      const r = await tick(world, { ...LIVE, ...extra });
      ok(r.status === 0 && r.merges.length === 0 && re.test(refs(r)) && ms(r).verdict === 'refused' && ms(r).merge_call === 'not made (refused)', `live refuses: ${name}`, `exit ${r.status} merges=${r.merges.length} ${ms(r).verdict}: ${refs(r)}`);
      ok(r.lockWrites.length === lockWritesWanted && (lockWritesWanted !== 2 || r.lock?.data?.holder === ''), `live refuses: ${name}: lock ${lockWritesWanted === 2 ? 'taken and released' : lockWritesWanted ? 'take refused, nothing held' : 'never written'}`, `${r.lockWrites.length} lock writes, holder=${r.lock?.data?.holder}`);
      return r;
    };
    const e = await tick(pilotWorld(), { ...LIVE, UPGRADE_NIGHT_LIVE_CLASSES: '' });
    ok(e.merges.length === 0 && e.lockWrites.length === 0 && /stateless-leaf class alone/.test(e.summary.why_none) &&
      /upgrade-night live: class allowlist: empty, so this tick merges nothing/.test(e.stderr), 'live with an empty allowlist never chooses or locks');
    for (const [name, file] of [['read-only', permRead], ['unreadable', join(tmp, 'absent')], ['overbroad', permWide]]) {
      const r = await tick(pilotWorld(), { ...LIVE, GH_TOKEN_PERMISSIONS_FILE: file });
      ok(r.merges.length === 0 && r.lockWrites.length === 0 && /rollback is unavailable/.test(r.summary.why_none), `the ${name} merge token blocks the pilot`);
    }
    const wp = pilotWorld(); wp.mergeViews = { [PILOT_PR]: { statusCheckRollup: [...wp.prs[PILOT_PR].statusCheckRollup, { __typename: 'StatusContext', context: 'ci/external', state: 'PENDING' }] } };
    await refusedLive('a pending commit status', wp, {}, /commit status ci\/external is pending \(PENDING\)/);
    const wb = pilotWorld(); const f0 = PILOT_PATH; wb.mainNewest = { [f0]: [{ sha: 'c'.repeat(40), at: '2026-11-01T12:00:00Z' }] }; wb.contains = { ['c'.repeat(40)]: false };
    await refusedLive("a head behind main by a commit that touches the PR's files", wb, {}, new RegExp(`head is behind main: ${f0.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} changed by cccccccc at 2026-11-01T12:00:00Z, which the head ${head.slice(0, 8)} does not contain`));
    const wc = pilotWorld(); wc.mainNewest = { [f0]: [{ sha: 'c'.repeat(40), at: '2026-11-01T12:00:00Z' }] }; wc.contains = { ['c'.repeat(40)]: true };
    const okc = await tick(wc, LIVE);
    ok(okc.merges.length === 1 && !/behind main/.test(refs(okc)), 'a head that contains main\'s newest commit to its files is not behind');
    const wv = pilotWorld(); wv.mergeViews = { [PILOT_PR]: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } };
    await refusedLive('a conflicting PR', wv, {}, /GitHub reads it CONFLICTING, not MERGEABLE/);
    const wh = pilotWorld(); wh.mergeViews = { [PILOT_PR]: { headRefOid: 'd'.repeat(40) } };
    await refusedLive('a head that moved after the tick chose it', wh, {}, /head moved: dddddddd is not the chosen head/);
    const wf = pilotWorld(); wf.mergeViews = { [PILOT_PR]: 'FAIL' };
    await refusedLive('an unreadable PR', wf, {}, /unreadable: the pull request \(gh pr view\)/);
    const held = lockOf({ holder: 'upgrade-night/other/1', phase: 'taken', purpose: 'merge step: #1', expires_at: '2026-11-02T07:05:00Z' });
    const wl = pilotWorld(); wl.lock = held;
    const rh = await refusedLive('a held lock', wl, {}, /the change lock is held by upgrade-night\/other\/1 \(taken: merge step: #1\) until 2026-11-02T07:05:00Z/, 0);
    ok(rh.lock?.data?.holder === 'upgrade-night/other/1' && rh.summary.change_lock?.outcome === 'not-taken', 'a held lock is left as it was');
    const wlr = pilotWorld(); wlr.lockRead = true;
    await refusedLive('an unreadable lock', wlr, {}, /unreadable: ConfigMap upgrade-agent\/upgrade-change-lock \(the read failed\)/, 0);
    const wnx = pilotWorld(); wnx.lock = lockOf({ holder: 'someone', expires_at: 'soon' });
    await refusedLive('a held lock with no readable expiry', wnx, {}, /held by someone with no readable expires_at .*fail closed/, 0);
    const wlw = pilotWorld(); wlw.lockWrite = true;
    await refusedLive('a lock write the API refuses', wlw, {}, /the change lock was not taken \(create refused: Error from server \(Forbidden\)/, 1);
    const wpz = pilotWorld(); wpz.pauseOnReread = 'tom 02:01';
    const rp = await refusedLive('a pause set during the tick', wpz, {}, /paused before the lock take: data\.pause is set/, 0);
    ok(rp.summary.change_lock?.why === 'paused (data.pause); no lock taken' && !JSON.stringify(rp.summary).includes('tom 02:01') &&
      !rp.stderr.includes('tom 02:01'), 'a pause set during the tick stops the lock take without copying its reason', JSON.stringify(rp.summary.change_lock));
    // a stale lock expires by its lease: taken over, then released
    const wx = baseWorld([4662]); wx.lock = lockOf({ holder: 'upgrade-night/crashed/2', phase: 'taken', expires_at: '2026-11-02T06:50:00Z' });
    const rx = await tick(wx);
    ok(rx.summary.change_lock?.before?.state === 'expired' && rx.summary.change_lock?.took_over_from === 'upgrade-night/crashed/2' && rx.summary.change_lock?.outcome === 'taken-and-released' && JSON.stringify(rx.lockWrites.map(x => x.argv[0])) === JSON.stringify(['replace', 'replace']) && rx.lock?.data?.holder === '', 'a lock whose lease expired is taken over (replace at its resourceVersion) and released', JSON.stringify(rx.summary.change_lock));
    ok(JSON.parse(rx.lockWrites[0].stdin).metadata.resourceVersion === '41', 'the take-over replace carries the resourceVersion it read');
    // a merge call that fails and leaves the PR open: lock released, verdict merge-failed
    const wmf = pilotWorld(); wmf.mergeExit = true;
    const rmf = await tick(wmf, LIVE);
    ok(rmf.merges.length === 1 && ms(rmf).verdict === 'merge-failed' && rmf.lock?.data?.holder === '' && /exit 1: GraphQL: merge refused/.test(ms(rmf).merge_call), 'a failed merge call with the PR still open: merge-failed, lock released', `${ms(rmf).verdict} ${ms(rmf).merge_call} holder=${rmf.lock?.data?.holder}`);
    // no candidate: the lock is still exercised; live mode does not run the step on a blocked PR
    const wn = baseWorld([]);
    const rn = await tick(wn);
    ok(rn.summary.change_lock?.outcome === 'taken-and-released' && ms(rn).verdict === 'not-run' && rn.lock?.data?.last_purpose === 'dryrun exercise: no candidate', 'no candidate: the lock is still taken and released, the step not run', JSON.stringify(rn.summary.change_lock));
    const wo = baseWorld([4662]); wo.mainCommits = { [fact(4662).files[0]]: [{ sha: 'e'.repeat(40), at: '2026-11-06T00:00:00Z' }] };
    const ro = await tick(wo);
    ok(ro.summary.would_merge_broad === null && ms(ro).chosen === false && ms(ro).pr === 4662 && ms(ro).lane_refusals?.[0]?.startsWith('not chosen by the tick') && /checks predate main/.test(refs(ro)), 'dry-run with no PR chosen: the step runs on the nearest lane-A candidate and records why it is refused', refs(ro));
    const rol = await tick(wo, LIVE);
    ok(ms(rol).verdict === 'not-run' && rol.merges.length === 0, 'live with no PR chosen: the merge step does not run', JSON.stringify(ms(rol)));
  });

  // OP1246: exercise the actual leaf gate with one mutation per sanitized shape.
  await part(4, 'the leaf gate, one change at a time (OP1246)', async () => {
    const ksList = w => w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'];
    const hrList = w => w.k8s['helmreleases.helm.toolkit.fluxcd.io'];
    const owned = w => ksList(w).items.at(-1).status.inventory.entries;
    const rendered = w => hrList(w).items.at(-1).status.inventory.entries;
    const release = w => hrList(w).items.at(-1);
    const ref = w => release(w).spec.chartRef;
    const sources = w => w.k8s[`${SOURCE_KIND}@fixture`];
    const source = w => sources(w).items[0];
    const sourceEntry = w => owned(w).find(e => e.id === SOURCE_ID);
    const removeSource = w => owned(w).splice(owned(w).indexOf(sourceEntry(w)), 1)[0];
    const image = { repo: IMAGE, from: { tag: '1.2.3', digest: OLD_DIGEST }, to: { tag: '1.2.4', digest: NEW_DIGEST } };
    const testLeaf = (w, read = () => sources(w)) => {
      const rec = { cluster_effect: 'immediate', targets: [PILOT_PATH.split('/app/')[0]] };
      const ks = ksList(w), hr = hrList(w);
      const facts = { ks, hr, rs: w.k8s['replicationsources.volsync.backube'], ceph: w.k8s['cephclusters.ceph.rook.io'],
        backups: w.k8s['backups.postgresql.cnpg.io'], schedules: w.k8s['scheduledbackups.postgresql.cnpg.io'],
        controllers: Object.fromEntries(Object.values(M.CONTROLLERS).map(plural => [plural, w.k8s[`${plural}.apps`]])) };
      return N.pilotLeaf(rec, M.settleScope(rec, ks, hr), facts, () => ({
        pods: w.k8s['pods@fixture'], cronjobs: w.k8s.cronjobs, pvcs: w.k8s.persistentvolumeclaims,
      }), rules, Verify, image, read);
    };

    const explicit = pilotWorld();
    ref(explicit).namespace = 'fixture';
    ok(testLeaf(explicit).chartSource?.revision === chartRevision, 'OP1246 accepts an explicit same-namespace chartRef');
    const legacy = pilotWorld();
    removeSource(legacy);
    delete release(legacy).spec.chartRef;
    ok(testLeaf(legacy, () => { throw new Error('unexpected chart read'); }).workload?.name === 'leaf',
      'OP1246 preserves the inventory path without a local source');

    for (const [name, mutate, reason] of [
      ['extra chart source', w => owned(w).push({ id: SOURCE_ID.replace('app-template', 'another-chart') }), /supported namespaced objects/],
      ['duplicate source entry', w => owned(w).push({ ...sourceEntry(w) }), /without duplicates/],
      ['duplicate Helm entry', w => rendered(w).push({ ...rendered(w)[0] }), /without duplicates/],
      ['duplicate entry across inventories', w => rendered(w).push({ ...owned(w)[1] }), /without duplicates/],
      ['cross-namespace source entry', w => { sourceEntry(w).id = SOURCE_ID.replace(/^fixture_/, 'elsewhere_'); }, /supported namespaced objects/],
      ['wrong source entry group', w => { sourceEntry(w).id = SOURCE_ID.replace('source.toolkit.fluxcd.io', 'example.invalid'); }, /supported namespaced objects/],
      ['source inventoried only by the neighbor', w => { removeSource(w); }, /inventoried by the leaf Kustomization/],
      ['source inventoried by Helm', w => rendered(w).push(removeSource(w)), /inventoried by the leaf Kustomization/],
      ['release absent from the Flux inventory', w => owned(w).shift(), /inventoried by the leaf Kustomization/],
      ['release labeled for another Kustomization', w => { release(w).metadata.labels = flux('neighbor', 'fixture'); }, /inventoried by the leaf Kustomization/],
      ['missing chartRef', w => { delete release(w).spec.chartRef; }, /match its HelmRelease chartRef/],
      ['chartRef name mismatch', w => { ref(w).name = 'another-chart'; }, /match its HelmRelease chartRef/],
      ['chartRef kind mismatch', w => { ref(w).kind = 'HelmChart'; }, /match its HelmRelease chartRef/],
      ['cross-namespace chartRef', w => { ref(w).namespace = 'elsewhere'; }, /match its HelmRelease chartRef/],
      ['both chart and chartRef', w => { release(w).spec.chart = { spec: { chart: 'another' } }; }, /match its HelmRelease chartRef/],
      ['live source in another namespace', w => { source(w).metadata.namespace = 'elsewhere'; }, /expected chart/],
      ['live source with wrong API group', w => { source(w).apiVersion = 'example.invalid/v1'; }, /expected chart/],
      ['multiple source matches', w => sources(w).items.push({ ...source(w) }), /source is unreadable/],
      ['source missing from the API', w => { sources(w).items = []; }, /source is unreadable/],
      ['unreadable source API', w => { w.k8s[`${SOURCE_KIND}@fixture`] = null; }, /source is unreadable/],
      ['lookalike source URL', w => { source(w).spec.url = 'oci://example.invalid/helm/app-template'; }, /expected chart/],
      ['source generation not observed', w => { source(w).metadata.generation++; }, /unsettled/],
      ['unknown source revision', w => { delete source(w).status.artifact; }, /source is unreadable/],
      ['wrong group on a core object', w => rendered(w).push({ id: 'fixture_other_example.invalid_Service' }), /supported namespaced objects/],
      ['wrong group on Ingress', w => rendered(w).push({ id: 'fixture_other_example.invalid_Ingress' }), /supported namespaced objects/],
      ['wrong group on Deployment', w => rendered(w).push({ id: 'fixture_other_example.invalid_Deployment' }), /supported namespaced objects/],
      ['wrong group on HelmRelease', w => owned(w).push({ id: 'fixture_other_example.invalid_HelmRelease' }), /supported namespaced objects/],
      ['wrong namespace on another resource', w => rendered(w).push({ id: 'elsewhere_other__Service' }), /supported namespaced objects/],
      ['arbitrary custom resource', w => owned(w).push({ id: 'fixture_other_example.invalid_Widget' }), /supported namespaced objects/],
      ['CRD', w => owned(w).push({ id: '_widgets.example.invalid_apiextensions.k8s.io_CustomResourceDefinition' }), /supported namespaced objects/],
      ['unsupported workload', w => rendered(w).push({ id: 'fixture_other_apps_StatefulSet' }), /supported namespaced objects/],
      ['malformed inventory entry', w => rendered(w).push({ id: 'malformed' }), /inventories must be complete/],
    ]) {
      const w = pilotWorld();
      mutate(w);
      const result = testLeaf(w);
      ok(reason.test(result.why), `OP1246 rejects ${name}`, JSON.stringify(result));
    }

    const w = pilotWorld();
    w.pilotChartOnRecheck = structuredClone(sources(w));
    w.pilotChartOnRecheck.items[0].status.artifact.revision = `5.4.0@sha256:${'5'.repeat(64)}`;
    const changed = await tick(w, PILOT_LIVE);
    ok(changed.summary.pilot.leaf?.chartSource?.revision === chartRevision && changed.merges.length === 0 &&
      changed.summary.merge_step?.lane_refusals.some(b => /leaf identity changed/.test(b)) && changed.lock?.data?.holder === '',
    'OP1246 refuses a changed chart artifact at the locked preflight', JSON.stringify(changed.summary.merge_step));
  });

  // OP556: the pin is good for one night, and the pilot waits for the earlier merges that reach
  // its target and have no final verdict. Both hold a new merge only: a merge already made is
  // still verified, and still reverted when it fails, whatever the night setting says by then.
  await part(2, 'the night of the pin, earlier merges, the release (OP556, OP1604)', async () => {
    const ON = { ...PILOT_LIVE, UPGRADE_NIGHT_PILOT_NIGHT: '2026-11-02' }, UNSET = /must name the one night of the pin/, OTHER = /for the night of [\d-]+ only/;
    const why = r => [...(r.summary.pilot?.blockers || []), ...refsOf(r)].join(' | ');
    const refsOf = r => [...(r.summary.merge_step?.pr_refusals || []), ...(r.summary.merge_step?.lane_refusals || [])];
    const held = (r, re) => r.status === 0 && r.merges.length === 0 && r.lock === null && re.test(why(r));

    // the night, by itself: a date in New York, whatever the date is in UTC
    const night = (value, at) => M.pilotNightRefusal(value, T(at), rules.night.timezone);
    for (const [name, at, open] of [['23:59 the evening before', '2026-11-02T04:59:59Z', false], ['00:00', '2026-11-02T05:00:00Z', true], ['00:59', '2026-11-02T05:59:00Z', true],
      ['01:30', '2026-11-02T06:30:00Z', true], ['04:45', '2026-11-02T09:45:59Z', true], ['23:59', '2026-11-03T04:59:59Z', true], ['00:00 the day after', '2026-11-03T05:00:00Z', false],
      ['01:30 a year later', '2027-11-02T06:30:00Z', false], ['01:30 daylight time, a year before', '2025-11-02T05:30:00Z', false]]) {
      ok((night('2026-11-02', at) === null) === open, `OP556: ${name} in New York is ${open ? '' : 'not '}in the night of 2026-11-02`, night('2026-11-02', at));
    }
    for (const bad of ['', undefined, '2 Nov 2026', '2026-11-2', '2026-11-02T00:00:00Z', ' 2026-11-02', '2026-11-02\n']) ok(UNSET.test(night(bad, NOW)), `OP556: ${JSON.stringify(bad)} names no night`, night(bad, NOW));
    ok(OTHER.test(night('2026-11-31', NOW)), 'OP556: a date that does not exist is no night');

    // through the tick: missing, malformed, another night, another year
    for (const [name, value, re] of [['missing', undefined, UNSET], ['malformed', '02-11-2026', UNSET], ['the night before', '2026-11-01', OTHER], ['the night after', '2026-11-03', OTHER], ['a wrong year', '2025-11-02', OTHER]]) {
      const r = await tick(pilotWorld(), { ...PILOT_LIVE, UPGRADE_NIGHT_PILOT_NIGHT: value });
      ok(held(r, re), `OP556: night ${name}: no merge, no lock, no failed tick`, `exit ${r.status} merges ${r.merges.length} ${why(r)}`);
    }
    // the edges of the window on the right night; the clock can pass an edge while the tick runs
    const fresh = at => ({ ...pilotWorld(), pilotGatus: health(healthRow('1', 30 - (T(at) - T(NOW)) / 1000)), pilotMergedAt: at });
    for (const [name, at, then, re] of [['00:59', '2026-11-02T05:59:00Z', null, /outside the merge window/], ['01:30', '2026-11-02T06:30:00Z', null, null], ['03:45', '2026-11-02T08:45:00Z', null, null], ['03:46', '2026-11-02T08:46:00Z', null, /^the pilot merges until 03:45 only.*now 03:46/], ['04:45', '2026-11-02T09:45:00Z', null, /^the pilot merges until 03:45 only.*now 04:45/], ['04:46', '2026-11-02T09:46:00Z', null, /outside the merge window/],
      ['01:29, ending 01:31', '2026-11-02T06:29:50Z', '2026-11-02T06:31:00Z', /outside the merge window/], ['03:45, ending 03:46', '2026-11-02T08:45:50Z', '2026-11-02T08:46:10Z', /the pilot merges until 03:45 only.*now 03:46/]]) {
      const w = fresh(at);
      if (T(at) < T('2026-11-02T06:40:00Z')) for (const c of w.prs[PILOT_PR].statusCheckRollup) c.startedAt = c.completedAt = '2026-11-02T05:50:00Z';
      const r = await tick(w, { ...ON, FAKE_NOW: at, ...(then ? { FAKE_NOW_THEN: JSON.stringify(['mergeStateStatus', then]) } : {}) });
      ok(r.status === 0 && (re ? r.merges.length === 0 && re.test(why(r)) : r.merges.length === 1), `OP556: a tick at ${name} on its night ${re ? 'does not merge' : 'merges'}`, `merges ${r.merges.length} ${why(r)}`);
    }

    // an earlier merge that reaches the target: in the history without a final verdict, or on
    // main since the last tick wrote the history
    const SHARED = 'kubernetes/shared/components/common/repos/app-template/ocirepository.yaml', ELSEWHERE = 'kubernetes/main/apps/x/app4001/app/helmrelease.yaml';
    const OLD = 'ed'.repeat(20), NEW = 'de'.repeat(20), OLD_ID = 'renovate-pr:' + 'ab'.repeat(12), VERIFY_JS = 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-verify.mjs';
    const commit = (sha, parent, file) => ({ sha, parents: [{ sha: parent }], commit: { message: 'chore: update (#4002)', author: { date: '2026-11-02T06:55:00Z' }, committer: { date: '2026-11-02T06:55:00Z' } }, files: [{ filename: file, status: 'modified' }] });
    const earlier = (w, file, actor = { kind: 'renovate', login: 'renovate[bot]' }) => {
      w.historySeed.items[OLD_ID] = { name: 'ghcr.io/example/app4001', from: '1.0.0', to: '1.1.0', type: 'minor', pr: 4001 };
      w.historySeed.events.push(History.makeEvent({ item_id: OLD_ID, type: 'merged', from: null, to: 'merged_unverified', at: '2026-11-02T06:50:00.000Z', actor, recorded_by: 'lane', attempt: 1,
        carrier: { repo: M.REPO, pr: 4001 }, evidence: { merge_commit: OLD } }));
      w.commitFiles[OLD] = commit(OLD, K8S0.sha, file);
      w.mainNewest = { [VERIFY_JS]: [{ sha: '6'.repeat(40), at: '2026-11-02T05:00:00Z' }] };
      return w;
    };
    const known = await tick(earlier(pilotWorld(), SHARED), ON);
    ok(held(known, /#4001 reaches the pinned target and has no final verdict yet \(not-yet\)/), 'OP556: no pilot while an earlier merge that reaches its target has no final verdict', why(known));
    const other = await tick(earlier(pilotWorld(), ELSEWHERE), ON);
    ok(other.merges.length === 1, 'OP556: an open merge that does not reach the target does not hold the pilot', why(other));
    const verdictWorld = (file, final) => {
      const w = earlier(pilotWorld(), file);
      w.k8s.configmaps.items.find(c => c.metadata.name === 'upgrade-lane-state').data.verify = JSON.stringify({ schema: Verify.VERIFY_SCHEMA, since: '2026-11-02T05:00:00.000Z', items: {}, done: final ? { [OLD_ID]: 'failed 2026-11-02T06:55:00.000Z' } : {} });
      return w;
    };
    const settledMerge = await tick(verdictWorld(SHARED, true), ON);
    ok(settledMerge.merges.length === 1, 'OP556: the same merge with a final verdict, even failed, no longer holds the pilot', why(settledMerge));
    const recentWorld = (author, file, from = 'compares') => {
      const w = verdictWorld(ELSEWHERE, true), c = { ...commit(NEW, OLD, file), author: { login: author } };
      w[from] = { [OLD]: { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, commits: [c] } };
      w.commitFiles[NEW] = c;
      return w;
    };
    // Flux has applied main (the settle gate is content), and the history does not know the merge yet
    const recent = await tick(recentWorld('renovate[bot]', SHARED), ON);
    ok(held(recent, /#4002 reaches the pinned target and has no final verdict yet \(not judged\)/), 'OP556: a Renovate merge on main since the last history write holds the pilot too', why(recent));
    const person = await tick(recentWorld('someone', SHARED), ON);
    ok(person.merges.length === 1, 'OP556: another author\'s change is the settle gate\'s matter: the verifier does not hold it against the pilot either', why(person));
    const blind = recentWorld('renovate[bot]', ELSEWHERE); blind.compares[OLD] = 'FAIL';
    ok(held(await tick(blind, ON), /unreadable: the earlier merges/), 'OP556: main unreadable since the last history write: no pilot');
    // GitHub's search index gave the history a newer merge (#4001, final) and not yet an older one
    const BASE = 'ba'.repeat(20), indexLag = commits => {
      const w = verdictWorld(commits.length > 1 ? ELSEWHERE : SHARED, true), id = 'renovate-pr:' + 'cd'.repeat(12);
      w.historySeed.items[id] = { name: 'ghcr.io/example/app4000', from: '1.0.0', to: '1.1.0', type: 'minor', pr: 4000 };
      w.historySeed.events.unshift(History.makeEvent({ item_id: id, type: 'merged', from: null, to: 'merged_unverified', at: '2026-11-02T04:30:00.000Z', actor: { kind: 'renovate', login: 'renovate[bot]' }, recorded_by: 'lane', attempt: 1,
        carrier: { repo: M.REPO, pr: 4000 }, evidence: { merge_commit: BASE } }));
      w.compares = { [BASE]: { status: 'ahead', ahead_by: commits.length, behind_by: 0, total_commits: commits.length, commits } };
      for (const c of commits) w.commitFiles[c.sha] = c;
      return w;
    };
    const renovates = c => ({ ...c, author: { login: 'renovate[bot]' } });
    const lagging = await tick(indexLag([renovates(commit(NEW, BASE, SHARED)), renovates(commit(OLD, NEW, ELSEWHERE))]), ON);
    ok(held(lagging, /#4002 reaches the pinned target and has no final verdict yet \(not judged\)/), 'OP556: a merge the search index gave late, older than the newest one recorded, holds the pilot', why(lagging));
    const allHeld = await tick(indexLag([renovates(commit(OLD, BASE, SHARED))]), ON);
    ok(allHeld.merges.length === 1, 'OP556: a merge the history holds counts once, with its verdict', why(allHeld));
    // a busy day by people and agents: their commits are listed, not read, and cost no night
    const others = Array.from({ length: 70 }, (_, n) => ({ ...commit((n + 32).toString(16).repeat(20), n ? (n + 31).toString(16).repeat(20) : OLD, SHARED), author: { login: 'someone' } }));
    const busyWorld = verdictWorld(ELSEWHERE, true); busyWorld.compares = { [OLD]: { status: 'ahead', ahead_by: 70, behind_by: 0, total_commits: 70, commits: others } };
    const busy = await tick(busyWorld, ON);
    ok(busy.merges.length === 1 && !busy.calls.some(c => c.argv.some(a => a.endsWith(`/commits/${others[0].sha}`))), 'OP556: 70 commits by others since the last recorded merge neither hold the pilot nor get read', why(busy));
    const raced = await tick(recentWorld('renovate[bot]', SHARED, 'comparesLocked'), ON);
    ok(raced.merges.length === 0 && refsOf(raced).some(b => /#4002 reaches the pinned target and has no final verdict yet \(not judged\)/.test(b)) && raced.lock?.data?.holder === '', 'OP556: and one that lands between the selection and the merge call', why(raced));

    // the dry-run shadow says it too, reads main once, and the tick writes to GitHub what it wrote before
    const shadowOf = async w => { const r = await tick(w, { GH_TOKEN_PERMISSIONS_FILE: pilotToken }); return { r, s: r.summary.pilot_shadow?.find(x => x.pr === PILOT_PR) || {}, gh: JSON.stringify(r.ghWrites.map(c => [c.argv, c.stdin])) }; };
    const seen = await shadowOf(earlier(pilotWorld(), SHARED)), clear = await shadowOf(earlier(pilotWorld(), ELSEWHERE));
    ok(seen.s.qualifies === false && /^#4001 reaches the pinned target and has no final verdict yet \(not-yet\)$/.test(seen.s.first_blocker) && seen.r.summary.would_merge === null && clear.s.qualifies === true && clear.r.summary.would_merge?.pr === PILOT_PR && seen.gh === clear.gh && seen.r.merges.length + clear.r.merges.length === 0,
      'OP556: the pilot shadow names the open merge, and nothing else in the dry run changes', JSON.stringify([seen.s, clear.s, seen.gh, clear.gh]));

    // a merge already made: the night is over, the setting names another night or none, and the
    // tick still verifies it, and still begins the revert it owes
    const LANDED = 'f'.repeat(40), landed = (minutes, crash) => {
      const at = new Date(T(NOW) + minutes * 60e3).toISOString(), w = fresh(at), rev = `main@sha1:${LANDED}`;
      w.list = w.list.filter(x => x.number !== PILOT_PR);
      w.commitFiles[LANDED] = { ...w.commitFiles[PILOT_HEAD], sha: LANDED, commit: { committer: { date: NOW }, message: 'pilot' } };
      w.k8s['gitrepositories.source.toolkit.fluxcd.io'].items[0].status.artifact.revision = rev;
      for (const k of w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items) k.status.lastAppliedRevision = k.status.lastAttemptedRevision = rev;
      w.k8s['helmreleases.helm.toolkit.fluxcd.io'].items.at(-1).status.history = [{ chartName: 'app-template', chartVersion: '5.4.0', status: 'deployed', lastDeployed: NOW }];
      const pin = w.commitFiles[PILOT_HEAD].files[0].patch.match(/\+\s+tag: (\S+)/)[1], pod = w.k8s[`pods@${w.k8s['deployments.apps'].items.at(-1).metadata.namespace}`].items[0];
      w.k8s['deployments.apps'].items.at(-1).spec.template.spec.containers = [{ name: 'main', image: `${IMAGE}:${pin}` }];
      Object.assign(pod.metadata, { uid: 'pod-2', creationTimestamp: new Date(T(NOW) + 60e3).toISOString() });
      pod.spec = { ...pod.spec, containers: [{ name: 'main', image: `${IMAGE}:${pin}` }] };
      pod.status = { phase: 'Running', conditions: [{ type: 'Ready', status: crash ? 'False' : 'True' }], containerStatuses: [{ name: 'main', ready: !crash, restartCount: crash ? 6 : 0, imageID: `${IMAGE}@${NEW_DIGEST}`,
        state: crash ? { waiting: { reason: 'CrashLoopBackOff' } } : { running: { startedAt: NOW } }, ...(crash ? { lastState: { terminated: { exitCode: 1, reason: 'Error' } } } : {}) }] };
      w.revertApi[`repos/${M.REPO}/pulls/${PILOT_PR}`] = { number: PILOT_PR, title: 'pilot', state: 'closed', merged: true, merged_at: NOW, merge_commit_sha: LANDED, merged_by: { login: 'haynes-ops-bot[bot]', type: 'Bot' },
        base: { ref: 'main', repo: { full_name: M.REPO } }, head: { sha: PILOT_HEAD, repo: { full_name: M.REPO } } };
      w.revertApi[`repos/${M.REPO}/git/ref/heads/main`] = { object: { sha: LANDED } };
      w.revertApi[`repos/${M.REPO}/git/matching-refs/heads/night/revert-${PILOT_PR}`] = [];
      w.promApi = { alerts: { alerts: [] }, 'status/runtimeinfo': { startTime: '2026-10-01T00:00:00Z' } };
      return { w, at };
    };
    const docNow = () => History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc;
    const stateNow = () => [...History.replay(docNow()).items.values()].map(s => s.item).find(i => i.rollback)?.state ?? null;
    const verifyOf = r => { for (const c of r.writes) { try { const d = JSON.parse(c.stdin).data; if (d?.verify) return d.verify; } catch {} } return null; };
    const nights = async (first, value, crash) => {
      const states = []; let last = first, verify = null;
      for (const minutes of [15, 30, 45]) {
        const { w, at } = landed(minutes, crash);
        w.lock = last.lock; w.historySeed = docNow();
        if (verify) w.k8s.configmaps.items.find(c => c.metadata.name === 'upgrade-lane-state').data.verify = verify;
        last = await tick(w, { ...PILOT_LIVE, UPGRADE_NIGHT_PILOT_NIGHT: value, FAKE_NOW: at });
        verify = verifyOf(last) ?? verify;
        states.push(stateNow());
        if (last.ghWrites.some(c => /git\/trees$/.test(c.argv[3]))) { states.push('revert begun'); break; }
      }
      return states.join();
    };
    for (const [name, value] of [['in the past', '2026-11-01'], ['unset', undefined], ['malformed', 'tonight']]) {
      const good = await nights(await tick(pilotWorld(), ON), value, false);
      ok(/done$/.test(good), `OP556: with the night ${name}, a merge already made is still verified`, good);
      const bad = await nights(await tick(pilotWorld(), ON), value, true);
      ok(/failed.*revert begun$/.test(bad), `OP556: with the night ${name}, a failed merge is still recorded and its revert begins`, bad);
    }

    // a failed merge that the lane did not make (2026-12-30: app-template, merged by a session) is
    // a practice verdict. The lane owes nothing for it, even when the verdict names it as the
    // cause: no revert, no claim, and the pilot goes on. If the pilot fails too, only it is reverted
    const HAND = { kind: 'hand', login: 'haynes-dev-bot[bot]' };
    const besideFailed = (w, attributed) => { // a Kustomization of #4001's target stays in Flux's retry loop
      const items = kind => w.k8s[`${kind}.toolkit.fluxcd.io`].items, rev = items('gitrepositories.source')[0].status.artifact.revision;
      items('kustomizations.kustomize').find(k => k.metadata.name === 'dev-env-h7-metadata-audit').status = { lastAppliedRevision: `main@sha1:${'7'.repeat(40)}`, lastAttemptedRevision: rev,
        conditions: [{ type: 'Reconciling', status: 'True', reason: 'ProgressingWithRetry' }, { type: 'Ready', status: 'False', reason: 'HealthCheckFailed' }] };
      w.mainNewest = { [VERIFY_JS]: [{ sha: '6'.repeat(40), at: '2026-11-02T05:00:00Z' }] };
      // main since #4001: another change to the same chart when the cause is unclear, then Flux's source
      const since = [...(attributed ? [] : [[NEW, SHARED]]), [K8S0.sha, ELSEWHERE], ...(rev.endsWith(LANDED) ? [[LANDED, PILOT_PATH]] : [])].map(([sha, file], i, all) => ({ ...commit(sha, i ? all[i - 1][0] : OLD, file), author: { login: 'someone' } }));
      for (const c of [commit(OLD, '8'.repeat(40), SHARED), ...since]) w.commitFiles[c.sha] ??= c;
      w.compares = { [OLD]: { status: 'ahead', ahead_by: since.length, behind_by: 0, total_commits: since.length, commits: since } };
      return w;
    };
    const foreignNight = async (attributed, crash) => {
      const runs = []; let last = null, verify = null;
      for (const minutes of [-15, 0, 15, 30]) {
        const at = new Date(T(NOW) + minutes * 60e3).toISOString(), w = besideFailed(minutes > 0 ? landed(minutes, crash).w : earlier(fresh(at), SHARED, HAND), attributed);
        if (last) { w.lock = last.lock; w.historySeed = docNow(); }
        if (verify) w.k8s.configmaps.items.find(c => c.metadata.name === 'upgrade-lane-state').data.verify = verify;
        last = await tick(w, { ...ON, FAKE_NOW: at });
        verify = verifyOf(last) ?? verify;
        const rec = Object.values(JSON.parse(verify).items).find(x => x.pr === 4001), item = History.replay(docNow()).items.get(OLD_ID).item;
        runs.push({ merges: last.merges.map(c => c.argv[2]).join(), verdict: `${rec.verdict}${rec.final ? ' final' : ''}`, cause: rec.attribution ?? null, practice: rec.practice, item: item.state, anchor: item.rollback ?? null,
          events: docNow().events.filter(e => e.item_id === OLD_ID).map(e => e.type).join(), claims: (last.summary.claims || []).filter(c => c.pr === 4001).map(c => `${c.live}/${c.wrote}`).join(),
          pilot: stateNow(), revert: last.summary.revert ? `${last.summary.revert.pr} ${last.summary.revert.outcome}` : null, owed: (last.summary.owed_work?.outstanding || []).map(o => o.pr).join(),
          written: last.ghWrites.map(c => `${c.argv[3]} ${/\/(git|pulls)\b/.test(c.argv[3]) ? c.stdin : ''}`).filter(x => /4001|\/git\/|\/pulls\b/.test(x)).map(x => x.slice(0, 120)) });
      }
      return runs;
    };
    for (const attributed of [false, true]) for (const crash of [false, true]) {
      const runs = await foreignNight(attributed, crash), [first, second, third, fourth] = runs, cause = attributed ? 'own-regression' : 'cannot-tell-which-change';
      const name = `OP556: a failed merge by someone else (${cause}), the pilot ${crash ? 'fails' : 'is good'}`, seen = JSON.stringify(runs);
      ok(!/ final/.test(first.verdict) && first.merges === '' && second.verdict === 'failed final' && second.cause === cause && second.practice === true && second.merges === String(PILOT_PR) && second.revert === null && second.claims === 'false/false',
        `${name}: it holds the pilot until its verdict is final, and the pilot merges in that run`, seen);
      ok(runs.every(r => r.item === 'merged_unverified' && r.anchor === null && r.events === 'merged' && !/4001/.test(`${r.revert} ${r.owed}`) && !r.written.some(x => /4001/.test(x))), `${name}: the lane owes and writes nothing for it`, seen);
      ok(crash ? third.pilot === 'failed' && third.revert === `${PILOT_PR} revert owed, recording the failed verification first` && fourth.owed === String(PILOT_PR) && fourth.revert.startsWith(`${PILOT_PR} `) && !/multiple/.test(fourth.revert) && fourth.written.some(x => /\/git\/trees /.test(x))
        : fourth.pilot === 'done' && runs.every(r => r.revert === null && r.written.length === 0), `${name}: ${crash ? 'only the pilot is reverted' : 'no revert at all'}`, seen);
    }

    // a late failure. The pilot's earlier end is asked again right before the call, after the
    // slot is reserved (the history write); the general window keeps its own end
    const passing = async (at, then) => { const r = await tick(fresh(at), { ...ON, FAKE_NOW: at, FAKE_NOW_THEN: JSON.stringify(['upgrade-night-history', then]) }); return { r, slot: docNow().meta.pilot?.state ?? null }; };
    const tooLate = await passing('2026-11-02T08:45:50Z', '2026-11-02T08:46:05Z'), inTime = await passing('2026-11-02T08:44:50Z', '2026-11-02T08:45:05Z');
    ok(tooLate.r.merges.length === 0 && tooLate.slot === 'no-merge' && /passed its time bound at the merge call/.test(why(tooLate.r)) && inTime.r.merges.length === 1 && inTime.slot === 'merged',
      'OP556: a run that passes 03:45 after it reserved the slot does not merge', `${tooLate.slot} ${why(tooLate.r)} / ${inTime.slot} ${why(inTime.r)}`);
    const general = t => ({ open: t <= T('2026-11-02T09:45:59Z'), local: new Date(t - 5 * 3600e3).toISOString().slice(11, 16) }), pw = M.pilotWindow(general);
    ok(M.PILOT_LAST_MERGE_LOCAL === '03:45' && pw(T('2026-11-02T08:45:59Z')).open && !pw(T('2026-11-02T08:46:00Z')).open && general(T('2026-11-02T08:46:00Z')).open && !pw(T('2026-11-02T10:00:00Z')).open && !pw(T('2026-11-02T10:00:00Z')).why && !M.pilotWindow(() => ({ open: true }))(0).open,
      'OP556: the pilot\'s end is 03:45, inside the general window, and an unknown time is closed');
    // a slow run gives way before it reserves the night's one slot, and the next run still merges
    const slowRun = async s => { const r = await tick(pilotWorld(), { ...ON, FAKE_NOW_THEN: JSON.stringify(['mergeStateStatus', new Date(T(NOW) + s * 1000).toISOString()]) }); return { r, slot: docNow().meta.pilot ?? null }; };
    const slow = await slowRun(121), justInTime = await slowRun(120);
    ok(slow.r.status === 0 && slow.r.merges.length === 0 && slow.slot === null && slow.r.lock?.data?.holder === '' && /too slow: 59s of its time budget are left, under the 60s/.test(why(slow.r)) && justInTime.r.merges.length === 1,
      'OP556: a run with under 60 s of its budget left reserves nothing; with 60 s it merges', `${JSON.stringify(slow.slot)} ${why(slow.r)} / ${why(justInTime.r)}`);

    // the 3-hour limit of a revert (night.claim.max_work_seconds, from the recorded failure),
    // and what the morning message says about a failure that stays in place
    const stateData = (r, key) => { let v = null; for (const c of r.writes) { try { v = JSON.parse(c.stdin).data?.[key] ?? v; } catch {} } return v; };
    const laneState = w => w.k8s.configmaps.items.find(c => c.metadata.name === 'upgrade-lane-state').data;
    const failNight = async () => { // merged at 02:00, the crash loop recorded at 02:15
      const first = await tick(pilotWorld(), ON), { w, at } = landed(15, true);
      w.lock = first.lock; w.historySeed = docNow();
      const r = await tick(w, { ...ON, FAKE_NOW: at });
      return { r, doc: docNow(), lock: r.lock, verify: verifyOf(r), morning: stateData(r, 'morning') };
    };
    const after = async (base, minutes, mut = () => {}) => {
      const { w, at } = landed(minutes, true);
      w.lock = base.lock; w.historySeed = structuredClone(base.doc);
      Object.assign(laneState(w), { verify: base.verify, morning: base.morning });
      mut(w);
      const r = await tick(w, { ...ON, FAKE_NOW: at });
      return { r, state: stateNow(), text: JSON.parse(stateData(r, 'morning')).text, begun: r.ghWrites.some(c => /git\/trees$/.test(c.argv[3])), revert: r.summary.revert, last: docNow().events.at(-1) };
    };
    const failedNight = await failNight(), LIMIT = 15 + rules.night.claim.max_work_seconds / 60;
    ok([...History.replay(failedNight.doc).items.values()].find(s => s.item.rollback)?.item.state === 'failed' && /need you/.test(JSON.parse(failedNight.morning).text), 'OP556: the failure is recorded 15 minutes after the merge', JSON.parse(failedNight.morning).text);
    ok(/ 1 failed verification, 1 need you/.test(JSON.parse(failedNight.morning).text) && JSON.parse(failedNight.morning).text.includes(`NEED YOU:\n- #${PILOT_PR} `) && /: failed, NOT taken back yet\n/.test(JSON.parse(failedNight.morning).text),
      'OP556: a failure that is still in place when a run ends needs the reader, by name', JSON.parse(failedNight.morning).text);
    const before = await after(failedNight, LIMIT - 1 / 60), over = await after(failedNight, LIMIT), overDoc = docNow(), nextDay = await after({ ...failedNight, doc: overDoc }, LIMIT + 1440);
    ok(before.begun && before.state !== 'escalated', 'OP556: one second before the 3 hours are over the revert still begins', `${before.state} ${JSON.stringify(before.revert)}`);
    ok(!over.begun && over.r.merges.length === 0 && over.state === 'escalated' && over.last.type === 'escalated' && over.last.class === 'revert-time-box' && over.revert.outcome === 'night stopped: revert needs a person',
      'OP556: 3 hours after the recorded failure the lane gives the revert up and says so', `${over.state} ${JSON.stringify(over.revert)}`);
    ok(/ 1 need you/.test(over.text) && over.text.includes(`- #${PILOT_PR} `) && /: failed, NOT taken back: the lane ran out of time; lane held; needs release file\n/.test(over.text), 'OP556: and the morning message counts it as "need you"', over.text);
    ok(/^Updates 3 Nov/.test(nextDay.text) && nextDay.state === 'escalated' && nextDay.text.includes(': failed, NOT taken back: the lane ran out of time; lane held; needs release file'), 'OP1600: and so does the message of the next day, while it holds the lane', `${nextDay.state} ${nextDay.text}`);

    // OP1604: the whole way out of a held lane. The merge above ended escalated; a reviewed file in
    // git releases it in dry run, and the next live run merges the next update of the same app.
    {
      const REL = join(tmp, 'release-res'), DECIDED = 'c5'.repeat(20), API = `repos/${M.REPO}/`, FILE = 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-release.json';
      cpSync(RES, REL, { recursive: true });
      const NEXT_PR = 60124, NEXT_HEAD = '7'.repeat(40), NEXT_DIGEST = `sha256:${'5'.repeat(64)}`, HELD = /an earlier lane merge still needs verification or recovery/;
      const releaseLog = r => r.stderr.split('\n').filter(l => / release: /.test(l)).map(l => l.slice(l.indexOf('release: ')));
      const release = async (doc, minutes, { entry = null, text = JSON.stringify({ schema: 'haynes.upgrade-release/v1', release: entry }), onMain = text, by = 'haynes-dev-bot[bot]', age = 30, red = () => false, version = '1.2.4', digest = version === '1.2.3' ? OLD_DIGEST : NEW_DIGEST, mut = () => {}, env = {}, args } = {}) => {
        const { w, at } = landed(minutes, false), ago = m => new Date(T(at) - m * 60e3).toISOString(), k8s = kind => w.k8s[kind].items;
        w.historySeed = structuredClone(doc); w.lock = over.r.lock;
        // the app was put in order by hand: it runs version@digest, and Flux applied the decision's commit
        const image = `${IMAGE}:${version}@${digest}`, pod = k8s('pods@fixture')[0];
        k8s('deployments.apps').at(-1).spec.template.spec.containers = pod.spec.containers = [{ name: 'main', image }];
        pod.status.containerStatuses[0].imageID = image; pod.status.conditions[0].lastTransitionTime = ago(20);
        k8s('gitrepositories.source.toolkit.fluxcd.io')[0].status.artifact.revision = `main@sha1:${DECIDED}`;
        for (const k of k8s('kustomizations.kustomize.toolkit.fluxcd.io')) k.status.lastAppliedRevision = k.status.lastAttemptedRevision = `main@sha1:${DECIDED}`;
        // one sample a minute
        w.pilotGatus = url => { const to = Number(url.searchParams.get('time')), from = to - Number(/\[(\d+)s\]/.exec(url.searchParams.get('query'))[1]), values = [];
          for (let t = Math.ceil(from / 60) * 60; t <= to; t += 60) values.push([t, red(T(at) - t * 1000) ? '0' : '1']);
          return health({ ...healthRow(), values }); };
        // the next update of the same app waits for the lane
        const f = { ...fact(4477), number: NEXT_PR, branch: 'renovate/fixture-leaf-next', title: 'fix(container): update image ghcr.io/fixture/leaf to 1.2.5', head_sha: NEXT_HEAD, head_committed_at: PRIOR_AT, files: [PILOT_PATH], labels: ['type/patch'],
          commits: [{ sha: NEXT_HEAD, authors: ['renovate[bot]'] }], packages: [{ name: IMAGE, update: 'patch', from: version, to: '1.2.5' }],
          checks: L.expectedChecks([PILOT_PATH], rules).expected.map(({ workflow, check }) => ({ workflow, name: check, status: 'COMPLETED', conclusion: 'SUCCESS', started_at: PRIOR_AT, completed_at: '2026-11-02T06:40:00Z' })) };
        w.list.unshift({ number: NEXT_PR, author: { login: 'app/renovate' } }); w.prs[NEXT_PR] = toGh(f); w.pilotPr = NEXT_PR; w.pilotMergedAt = at;
        w.commitFiles[NEXT_HEAD] = { sha: NEXT_HEAD, parents: [{ sha: K8S0.sha }], files: [{ filename: PILOT_PATH, status: 'modified', additions: 1, deletions: 1, patch: `@@ -10,2 +10,2 @@\n           repository: ${IMAGE}\n-          tag: ${version}@${digest}\n+          tag: 1.2.5@${NEXT_DIGEST}` }] };
        // the mounted file, and what GitHub says of the commit and the pull request that made it
        writeFileSync(join(REL, 'night-release.json'), text);
        Object.assign(w.revertApi, { [PILOT_REVERT_PULLS.replaceAll(PILOT_PR, NEXT_PR)]: [],
          [`${API}commits?sha=main&path=${encodeURIComponent(FILE)}&per_page=1`]: [{ sha: DECIDED }],
          [`${API}commits/${DECIDED}`]: { sha: DECIDED, commit: { message: 'chore(upgrade-agent): release the night lane from #60123 (#9100)\n\ntext' }, files: [{ filename: FILE, sha: createHash('sha1').update(`blob ${Buffer.byteLength(onMain)}\0${onMain}`).digest('hex') }] },
          [`${API}pulls/9100`]: { number: 9100, state: 'closed', merged: true, merged_at: ago(age), merge_commit_sha: DECIDED, merged_by: { login: by, type: 'Bot' }, base: { ref: 'main' } } });
        mut(w, ago);
        const r = await tick(w, { FAKE_NOW: at, GH_TOKEN_PERMISSIONS_FILE: pilotToken, ...env }, args, { res: REL });
        const held = [...(r.summary.pilot?.blockers || []), ...refsOf(r), ...(r.summary.pilot_shadow || []).map(x => x.first_blocker)].filter(Boolean).join(' | ');
        return { r, log: releaseLog(r), state: stateNow(), doc: docNow(), text: JSON.parse(stateData(r, 'morning') ?? '{}').text ?? '', held, reads: r.calls.filter(c => c.argv.some(a => /night-release|\/commits\/c5c5|9100/.test(a))).length };
      };
      const NIGHT = 1440 - 30, LIVE2 = { ...PILOT_LIVE, UPGRADE_NIGHT_PILOT_PR: String(NEXT_PR), UPGRADE_NIGHT_PILOT_HEAD: NEXT_HEAD, UPGRADE_NIGHT_PILOT_NIGHT: '2026-11-03' };
      const seen = x => JSON.stringify([x.r.status, x.log, x.state, x.held, x.text]), said = (x, re) => x.r.status === 0 && re.test(x.log[0] || '') && x.state === 'escalated' && x.r.merges.length === 0 && x.doc.events.length === overDoc.events.length + 1;
      const waiting = await release(overDoc, NIGHT), doc = waiting.doc, seed = JSON.parse(waiting.log[0].slice(waiting.log[0].indexOf('{')));
      ok(waiting.log.length === 1 && /^release: PR 60123 holds the lane\. To release it: runbook, "What releases the lane"\. Its entry: \{/.test(waiting.log[0]) && waiting.reads === 0 && !('release' in waiting.r.summary) && waiting.text.includes('; lane held; needs release file\n'),
        'OP1604: an empty file releases nothing and asks GitHub nothing; the log has the entry to copy, the message names the file', seen(waiting));
      const { id: heldId, state: heldItem } = (([id, s]) => ({ id, state: s.item }))([...History.replay(overDoc).items].find(([, s]) => s.item.rollback));
      ok(JSON.stringify(seed) === JSON.stringify({ item: heldId, pr: PILOT_PR, merge_commit: LANDED, attempt: 1, class: 'revert-time-box', escalated_at: heldItem.observed_at, runs: [{ name: IMAGE, version: '' }], reason: '', evidence: '' }), 'OP1604: that entry is the held merge, to be completed with runs, reason and evidence', JSON.stringify(seed));
      const entry = { ...seed, runs: [{ name: IMAGE, version: '1.2.4' }], reason: 'the crash loop was a missing secret; healthy since', evidence: 'https://example.com/note' };
      const shut = await release(doc, NIGHT + 15, { env: LIVE2 });
      ok(shut.r.status === 0 && shut.r.merges.length === 0 && HELD.test(shut.held), 'OP1604: without the file the next live run stays held', seen(shut));
      const used = await release(doc, NIGHT + 15, { entry }), event = used.doc.events.find(e => e.type === 'resolved');
      ok(used.log.join() === 'release: PR 60123 written: done, by hand through PR 9100; it no longer holds the lane from the next run' && used.state === 'done' && used.r.summary.release?.status === 'written' && !used.text.includes(`#${PILOT_PR}`),
        'OP1604: with it the dry run writes the event, and the message has no line for the merge any more', seen(used));
      ok(event && event.to === 'done' && event.actor.kind === 'hand' && event.actor.login === 'haynes-dev-bot[bot]' && event.recorded_by === 'lane' && !('class' in event) && event.reason === `released through #9100: ${entry.reason}` && event.evidence.url === entry.evidence && event.evidence.checks[0] === `runs: ${IMAGE} 1.2.4`
        && ['applied', 'helmreleases', 'rollout', 'pods', 'alerts', 'image', 'stable', 'app-check'].every(f => event.evidence.checks.some(c => c.startsWith(`${f}: pass`))), 'OP1604: the event names who decided, the note and every fact the lane read', JSON.stringify(event));
      ok(used.r.summary.would_merge === null && used.r.merges.length === 0, 'OP1604: the run that writes it still counts as held', JSON.stringify(used.r.summary.would_merge));
      const next = await release(used.doc, NIGHT + 30, { entry }), live = await release(used.doc, NIGHT + 30, { entry, env: LIVE2 });
      ok(next.r.summary.would_merge?.pr === NEXT_PR && live.r.status === 0 && live.r.merges.length === 1 && live.r.merges[0].argv[2] === String(NEXT_PR), 'OP1604: the next run is free: dry run would merge the next update, live merges it', seen(live));
      ok(next.log.length === 1 && /^release: PR 60123 REFUSED: its item is done now, not escalated; nothing written$/.test(next.log[0]) && next.reads === 0 && next.doc.events.filter(e => e.type === 'resolved').length === 1 && !next.text.includes('release'), 'OP1604: an entry works once; left in the file it is only a log line', seen(next));

      // the app went back to the old version by hand: the lane is free, and the version stays bad
      const old = { ...entry, runs: [{ name: IMAGE, version: '1.2.3' }] }, back = await release(doc, NIGHT + 15, { entry: old, version: '1.2.3' }), bad = d => RF.rememberedReverted(History.historyItems(d), IMAGE, '1.2.4').length;
      ok(back.state === 'done' && /its version stays remembered as bad/.test(back.log[0]) && back.doc.events.at(-1).class === 'taken-back' && bad(back.doc) === 1 && bad(used.doc) === 0, 'OP1604: an update taken back by hand is released, and its version stays blocked', seen(back));
      const other = await release(doc, NIGHT + 15, { entry: old });
      ok(said(other, /NOT YET: image: /), 'OP1604: the file cannot name a version the app does not run', seen(other));

      // who, when, which file, and which run
      for (const [name, o, re] of [['merged by the lane\'s own login', { by: 'haynes-ops-bot[bot]' }, /REFUSED: pull request 9100 was merged by haynes-ops-bot\[bot\] \(shepherd\), not by a session or a person; nothing written$/],
        ['older than 7 days', { age: 7 * 1440 + 1 }, /REFUSED: the decision \(pull request 9100\) is older than 7 days/], ['another file on main than the mounted one', { onMain: '{}' }, /NOT YET: this run has another version of the file than main/],
        ['a red app', { red: ms => ms < 180e3 }, /NOT YET: app-check: /],
        ['a live run', { env: LIVE2 }, /NOT YET: every fact passed; a live run does not write a release/], ['GitHub silent about the commit', { mut: w => { delete w.revertApi[`${API}commits/${DECIDED}`]; } }, /NOT YET: unreadable: what c5c5c5c5 did to the file/]]) {
        const x = await release(doc, NIGHT + 15, { entry, ...o });
        ok(said(x, re) && x.log.length === 2 && x.text.includes(`; lane held; release ${/REFUSED/.test(x.log[0]) ? 'refused' : 'waits'}\n`) && x.r.summary.release?.status === (/REFUSED/.test(x.log[0]) ? 'refused' : 'waits'), `OP1604: ${name}: nothing written, the lane stays held, the log and the message say so`, seen(x));
      }
      const conflict = await release(doc, NIGHT + 15, { entry, mut: w => { w.historyConflict = true; } }), again = await release(conflict.doc, NIGHT + 30, { entry });
      ok(said(conflict, /NOT YET: not written: conflict; nothing written; read again next run, until /) && again.state === 'done', 'OP1604: a write conflict writes nothing, and the next run writes it', seen(conflict));
      const week = await release(doc, NIGHT + 15 + 7 * 1440, { entry, age: 7 * 1440 });
      ok(week.state === 'done', 'OP1604: at exactly 7 days it still counts', seen(week));
      // paused, with another merge of the lane still to be judged (without one a paused run reads nothing at all)
      const more = structuredClone(doc), OTHER_ID = 'renovate-pr:' + 'fe'.repeat(12), step = (type, from, to, n, o) => more.events.push(History.makeEvent({ item_id: OTHER_ID, type, from, to, at: new Date(T(NOW) + (LIMIT + n) * 60e3).toISOString(), actor: { kind: 'lane' }, recorded_by: 'lane', reason: 'made up', carrier: { repo: M.REPO, pr: 4003, head: PILOT_HEAD }, lane: 'A-night', ...o }));
      more.items[OTHER_ID] = { name: 'ghcr.io/example/app4003', from: '1.0.0', to: '1.1.0', type: 'minor', pr: 4003 };
      step('observed', null, 'needed', 1, { class: 'cluster-change' }); step('merge-attempted', 'needed', 'in_progress', 2, { attempt: 1 }); step('merged', 'in_progress', 'merged_unverified', 3, { attempt: 1, evidence: { merge_commit: 'fe'.repeat(20) } });
      const paused = await release(more, NIGHT + 15, { entry, mut: w => { laneState(w).pause = 'by hand'; } });
      ok(/^release: PR 60123 NOT YET: the lane is paused; nothing written; read again next run$/.test(paused.log[0] || '') && paused.reads === 0 && paused.state === 'escalated', 'OP1604: a paused lane reads and releases nothing', seen(paused));
      const local = await release(doc, NIGHT + 15, { entry, args: [] });
      ok(local.r.status === 0 && local.r.writes.length === 0 && /NOT YET: every fact passed; a local run/.test(local.log[0]), 'OP1604: a run without --write-state checks and writes nothing', seen(local));

      // the two other kinds of item go the same way: the entry of the log, only the empty fields filled in,
      // is accepted, the event is written, and the next live run merges the next update
      const wayOut = async (name, kind, held, fill, o = {}) => {
        const wait = await release(held, NIGHT, o), copy = JSON.parse(wait.log[0]?.slice(wait.log[0].indexOf('{')) ?? '{}'), filled = { ...copy, reason: entry.reason, evidence: entry.evidence, runs: (copy.runs || []).map(r => ({ ...r, version: fill })) };
        ok(copy.item?.startsWith(`${kind}:`) && copy.pr === PILOT_PR && copy.class === 'revert-time-box' && copy.runs.length === 1 && copy.runs[0].version === '' && copy.reason === '' && copy.evidence === '', `OP1604: ${name}: the held merge is a ${kind} item, and the log has its entry`, seen(wait));
        const shut = await release(wait.doc, NIGHT + 15, { ...o, env: LIVE2 }), used = await release(wait.doc, NIGHT + 15, { ...o, entry: filled }), event = used.doc.events.find(e => e.type === 'resolved'), live = await release(used.doc, NIGHT + 30, { ...o, entry: filled, env: LIVE2 });
        ok(shut.r.merges.length === 0 && HELD.test(shut.held) && used.state === 'done' && used.log.length === 1 && /^release: PR 60123 written: done, by hand through PR 9100; /.test(used.log[0]) && used.r.summary.release?.status === 'written', `OP1604: ${name}: with that entry the dry run writes the event`, seen(used));
        ok(event?.item_id === copy.item && event.to === 'done' && !('class' in event) && event.evidence.checks[0] === `runs: ${copy.runs[0].name} ${fill}` && event.evidence.checks.some(c => c.startsWith('image: pass (')), `OP1604: ${name}: the event names the item and what runs`, JSON.stringify(event));
        ok(live.r.status === 0 && live.r.merges.length === 1 && live.r.merges[0].argv[2] === String(NEXT_PR), `OP1604: ${name}: the next run is free, and live merges the next update`, seen(live));
        return { wait, filled, used, event };
      };
      // an update of a digest: merged by the lane, failed, never taken back
      asDigest = true;
      const pinNight = await failNight(), pinOver = await after(pinNight, LIMIT), pinDoc = docNow(), DIGEST = { version: '1.2.3', digest: NEW_DIGEST };
      ok(pinOver.state === 'escalated' && pinOver.last.class === 'revert-time-box', 'OP1604: the lane merges an update of a digest, and gives its revert up', JSON.stringify(pinOver.last));
      const pinned = await wayOut('an update of a digest', 'image-pin', pinDoc, NEW_DIGEST, DIGEST), named = version => ({ ...pinned.filled, runs: [{ name: IMAGE, version }] });
      const byTag = await release(pinned.wait.doc, NIGHT + 15, { ...DIGEST, entry: named('1.2.3') }), third = await release(pinned.wait.doc, NIGHT + 15, { ...DIGEST, digest: NEXT_DIGEST, entry: named(NEXT_DIGEST) }), undone = await release(pinned.wait.doc, NIGHT + 15, { version: '1.2.3', entry: named('2222222') });
      ok(said(byTag, /REFUSED: runs names 1\.2\.3 for ghcr\.io\/fixture\/leaf, an update of a digest: name the digest that runs; nothing written$/) && said(third, /REFUSED: runs names sha256:5{64} for ghcr\.io\/fixture\/leaf, and its order with 3333333 is not readable: only if /) && undone.state === 'done' && undone.doc.events.at(-1).class === 'taken-back',
        'OP1604: ... the tag says nothing, an unknown digest is refused, and the old digest is the update taken back', [seen(byTag), seen(third), seen(undone)].join(' '));
      asDigest = false;

      // our own image: the merge changed its source, and the cluster got it by the digest that main pins later.
      // The pilot merges no such update, so this is the history of the merge above with the item of one
      const PIN_PR = 60125, PIN = 'ab'.repeat(20), SOURCE = 'scripts/audio-authoring/Dockerfile', soon = m => new Date(T(NOW) + m * 60e3).toISOString(), ownRules = structuredClone(rules);
      Object.assign(ownRules.own_images.find(o => o.id === 'audio-authoring'), { image: IMAGE, pins: [PILOT_PATH] });
      const own = History.laneItem(toGh({ ...fact(4477), number: PILOT_PR, title: 'fix(deps): update dependency PyYAML to v6.0.4', files: [SOURCE], labels: ['type/patch'], packages: [{ name: 'PyYAML', update: 'patch', from: '==6.0.3', to: '==6.0.4' }] }), M.REPO, ownRules, PRIOR_AT);
      const ownDoc = JSON.parse(JSON.stringify(overDoc).replaceAll(heldId, own.id)); ownDoc.items[own.id] = { ...own.desc, pilot: overDoc.items[heldId].pilot }; ownDoc.events = ownDoc.events.map(({ id: _, ...e }) => History.makeEvent(e));
      const PIN_ITEM = 'image-pin:' + '7'.repeat(24); ownDoc.items[PIN_ITEM] = { name: IMAGE, from: '2222222', to: '3333333', type: 'digest', pr: PIN_PR };
      for (const [type, from, to, m, o] of [['merged', null, 'merged_unverified', 10, { actor: { kind: 'renovate', login: 'renovate[bot]' }, evidence: { merge_commit: PIN } }], ['verified', 'merged_unverified', 'done', 40, { actor: { kind: 'lane' }, evidence: { checks: ['pods: pass'] } }]])
        ownDoc.events.push(History.makeEvent({ item_id: PIN_ITEM, type, from, to, at: soon(m), recorded_by: 'lane', attempt: 1, carrier: { repo: M.REPO, pr: PIN_PR }, ...o }));
      const builtAs = pinnedAt => w => {
        writeFileSync(join(REL, 'upgrade-rules.json'), JSON.stringify(ownRules));
        w.commitFiles[PIN] = { ...w.commitFiles[LANDED], sha: PIN }; w.commitFiles[LANDED] = { ...w.commitFiles[LANDED], files: [{ filename: SOURCE, status: 'modified', patch: '@@ -1 +1 @@' }] };
        w.mainNewest = { ...w.mainNewest, [PILOT_PATH]: [...(pinnedAt ? [{ sha: PIN, at: pinnedAt, message: `chore: pin (#${PIN_PR})` }] : []), { sha: '0'.repeat(40), at: '2026-10-01T00:00:00Z', message: 'feat: the app (#1)' }] };
        w.revertApi[`${API}compare/${PIN}...${DECIDED}?per_page=1`] = { status: 'ahead' };
        w.prs[PIN_PR] = { commits: [{ oid: '6'.repeat(40), committedDate: soon(8) }] };
        w.revertApi[`${API}actions/runs?head_sha=${LANDED}&per_page=50`] = { workflow_runs: [{ path: '.github/workflows/audio-authoring-build.yml', status: 'completed', conclusion: 'success', created_at: soon(1), updated_at: soon(6) }] };
      };
      const built = await wayOut('our own image', 'own-image', ownDoc, '6.0.4', { mut: builtAs(soon(10)) }), UNSEEN = 'our own image: the versions inside it were not checked';
      ok(built.event?.reason.includes(UNSEEN) && built.used.log[0].includes(`; ${UNSEEN}; `) && built.event.evidence.checks.some(c => c.startsWith(`pin: pass (pinned by #${PIN_PR} `)), 'OP1604: ... the event and the log say that the versions inside it are the word of the file', JSON.stringify(built.event));
      const unpinned = await release(built.wait.doc, NIGHT + 15, { entry: built.filled, mut: builtAs(null) });
      ok(unpinned.r.status === 0 && unpinned.state === 'escalated' && unpinned.doc.events.every(e => e.type !== 'resolved') && /NOT YET: pin: waiting \(awaiting the digest pin of audio-authoring: the build finished at /.test(unpinned.log[0]), 'OP1604: ... and as long as main does not pin the new build, nothing is released', seen(unpinned));
      cpSync(join(RES, 'upgrade-rules.json'), join(REL, 'upgrade-rules.json'));

      // a file nobody can read, or a module that does not load, costs the run nothing else
      const plain = r => JSON.stringify([r.r.summary.would_merge, r.r.recs.map(x => [x.pr, x.lane, x.gates?.blockers]), r.r.writes.map(c => c.argv), r.doc]);
      const empty = await release(doc, NIGHT + 15), garbage = await release(doc, NIGHT + 15, { text: '{ "schema": ' }), missing = await release(doc, NIGHT + 15, { mut: () => rmSync(join(REL, 'night-release.json')) });
      writeFileSync(join(REL, 'night-release.mjs'), 'export const = 1;\n');
      const broken = await release(doc, NIGHT + 15, { entry });
      for (const [name, x] of [['a file that is not JSON', garbage], ['a missing file', missing], ['a module that does not load', broken]]) ok(x.r.status === 0 && /^release: FILE UNREADABLE: .+; nothing written$/.test(x.log[0] || '') && plain(x) === plain(empty) && x.r.summary.release?.status === 'unreadable',
        `OP1604: ${name}: said once, and everything else of the run is as with an empty file`, seen(x));
      ok(/; lane held; release refused\n/.test(garbage.text), 'OP1604: and the message says the file was refused', garbage.text);
    }

    // a night on which the pilot does not merge: one line in the morning message with the last
    // reason from the pilot's time, although the later runs say "outside the merge window"
    const runAt = async (w, at, { morning = null, doc = null, ...env } = {}) => {
      if (doc) w.historySeed = structuredClone(doc);
      if (morning) laneState(w).morning = morning;
      const r = await tick(w, { ...ON, FAKE_NOW: at, ...env }), text = JSON.parse(stateData(r, 'morning')).text;
      return { r, morning: stateData(r, 'morning'), text, line: text.split('\n').filter(l => l.startsWith(`Pilot #${PILOT_PR} `)).join('|'), doc: docNow() };
    };
    const FIVE = '2026-11-02T10:45:00Z', REAL = /: not merged; #400[12] reaches the pinned target and has no final verdict yet \(not(-yet| judged)\)$/;
    const blockedRun = await runAt(earlier(fresh(NOW), SHARED), NOW), lastRun = await runAt(earlier(fresh(FIVE), SHARED), FIVE, { morning: blockedRun.morning });
    ok(REAL.test(blockedRun.line) && lastRun.line === blockedRun.line && /outside the merge window/.test(lastRun.r.summary.why_none), 'OP556: the 05:45 run keeps the reason from the pilot\'s time', `${lastRun.line} / ${lastRun.r.summary.why_none}`);
    const EDGE = '2026-11-02T08:45:50Z', lateRun = await runAt(fresh(EDGE), EDGE, { morning: blockedRun.morning, FAKE_NOW_THEN: JSON.stringify(['mergeStateStatus', '2026-11-02T08:46:10Z']) }), onlyLate = await runAt(fresh(EDGE), EDGE, { FAKE_NOW_THEN: JSON.stringify(['mergeStateStatus', '2026-11-02T08:46:10Z']) });
    ok(lateRun.line === blockedRun.line && /not merged; the pilot merges until 03:45 only/.test(onlyLate.line), 'OP556: a run that only came too late is the reason when there is no other', `${lateRun.line} / ${onlyLate.line}`);
    // the slot was used and the merge not made: the runs after it say only that the slot is used
    const spent = await runAt(recentWorld('renovate[bot]', SHARED, 'comparesLocked'), NOW), LATER = '2026-11-02T07:15:00Z', afterSpent = await runAt(fresh(LATER), LATER, { morning: spent.morning, doc: spent.doc });
    ok(spent.doc.meta.pilot?.state === 'no-merge' && REAL.test(spent.line) && afterSpent.line === spent.line && afterSpent.r.merges.length === 0 && !/reaches the pinned target/.test(afterSpent.r.summary.why_none), 'OP556: once the slot is used, the reason stays that of the run that used it', `${spent.line} / ${afterSpent.line} / ${afterSpent.r.summary.why_none}`);
    const otherNight = await runAt(earlier(fresh(NOW), SHARED), NOW, { UPGRADE_NIGHT_PILOT_NIGHT: '2026-11-03' }), dryNight = await runAt(earlier(fresh(NOW), SHARED), NOW, { UPGRADE_NIGHT_MODE: 'dryrun' });
    ok([otherNight, dryNight].every(x => x.line === '' && !('pilot_night' in JSON.parse(x.morning).facts)) && !/^Pilot /m.test(JSON.parse(failedNight.morning).text), 'OP556: no such line on another night, in dry run, or when the pilot merged', [otherNight.text, dryNight.text].join(' / '));
    // the reply to the merge call was lost: the slot is reserved and the lock says merging or unknown
    const lostReply = await tick({ ...pilotWorld(), mergeKilled: true }, ON);
    ok(docNow().meta.pilot?.state === 'reserved' && lostReply.lock?.data?.phase === 'merge-unknown', 'OP556: the lost reply leaves a reserved slot', JSON.stringify(docNow().meta.pilot));
    const { w: lostWorld } = landed(5, false);
    lostReply.lock.data.phase = 'merging';
    const found = await nights(lostReply, '2026-11-01', true);
    ok(docNow().meta.pilot?.state === 'merged' && /failed.*revert begun$/.test(found) && lostWorld.list.every(x => x.number !== PILOT_PR), 'OP556: with the night in the past, a merge whose reply was lost is still found, judged and its revert begins', found);
  });

  // OP1236: each ordinary-route refusal stands on its own against the same
  // otherwise healthy fixture used by the live stub run.
  await part(3, 'each refusal of the pilot, and its shadow (OP1236, OP1544)', async () => {
    const ksOf = w => w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items.at(-1);
    const hrOf = w => w.k8s['helmreleases.helm.toolkit.fluxcd.io'].items.at(-1);
    const dOf = w => w.k8s['deployments.apps'].items.at(-1);
    const changeView = (w, p) => Object.assign(w.prs[PILOT_PR], p);
    const matrix = [
      ['missing pin PR', null, { UPGRADE_NIGHT_PILOT_PR: '' }, /explicit pilot/],
      ['missing pin SHA', null, { UPGRADE_NIGHT_PILOT_HEAD: '' }, /explicit pilot/],
      ['short SHA', null, { UPGRADE_NIGHT_PILOT_HEAD: PILOT_HEAD.slice(0, 8) }, /explicit pilot/],
      ['moved selected head', null, { UPGRADE_NIGHT_PILOT_HEAD: 'a'.repeat(40) }, /head is unavailable or moved/],
      ['broad class', null, { UPGRADE_NIGHT_LIVE_CLASSES: 'cluster-change' }, /class alone/],
      ['broad class alongside pilot', null, { UPGRADE_NIGHT_LIVE_CLASSES: 'stateless-leaf cluster-change' }, /class alone/],
      ['major', w => changeView(w, { labels: [{ name: 'type/major' }] }), {}, /major/],
      ['extra PR commit before the pin', w => { w.prs[PILOT_PR].commits.unshift({ oid: 'e'.repeat(40), authors: [{ login: 'renovate[bot]' }] }); }, {}, /exactly one commit/],
      ['shared', w => changeView(w, { files: [{ path: 'kubernetes/shared/components/arc/dind/dind.yaml' }] }), {}, /not name one private leaf|EXCLUDED/],
      ['shared app-template edit with the image pin', w => changeView(w, { changedFiles: 2, files: [
        { path: PILOT_PATH }, { path: 'kubernetes/shared/components/common/repos/app-template/ocirepository.yaml' },
      ] }), {}, /not name one private leaf|EXCLUDED|has durable state/],
      ['chartRef changed in the image-pin commit', w => {
        const file = w.commitFiles[PILOT_HEAD].files[0];
        file.additions++; file.deletions++;
        file.patch += '\n-    name: another-chart\n+    name: app-template';
      }, {}, /edit only one third-party tag/],
      ['multi-target', w => changeView(w, { files: [{ path: PILOT_PATH }, { path: 'kubernetes/main/apps/fixture/another/app/helmrelease.yaml' }], changedFiles: 2 }), {}, /not name one private leaf/],
      ['own image', w => changeView(w, { files: [{ path: 'scripts/audio-authoring/Dockerfile' }] }), {}, /not name one private leaf|checks-incomplete/],
      ['no previous digest', w => { w.commitFiles[PILOT_HEAD].files[0].patch = w.commitFiles[PILOT_HEAD].files[0].patch.replace(`@${OLD_DIGEST}`, ''); }, {}, /digest pin/],
      ['untied repository', w => { w.commitFiles[PILOT_HEAD].files[0].patch = w.commitFiles[PILOT_HEAD].files[0].patch.replace(IMAGE, 'ghcr.io/fixture/other'); }, {}, /digest pin/],
      ['stale checks', w => { w.prs[PILOT_PR].statusCheckRollup.forEach(c => { c.completedAt = '2026-10-20T06:40:00Z'; }); }, {}, /checks older/],
      ['bad check timestamp', w => { w.prs[PILOT_PR].statusCheckRollup[0].completedAt = null; }, {}, /missing or stale checks/],
      ['no Gatus series', w => { w.pilotGatus = health(); }, {}, /Gatus series/],
      ['stale Gatus success', w => { w.pilotGatus = health(healthRow('1', 301)); }, {}, /no fresh passing sample/],
      ['red Gatus', w => { w.pilotGatus = health(healthRow('0')); }, {}, /no fresh passing sample/],
      ['two Gatus identities', w => { w.pilotGatus = health(healthRow(), healthRow('1', 60, 'external')); }, {}, /unambiguous Gatus/],
      ['duplicate Gatus series', w => { w.pilotGatus = health(healthRow(), healthRow()); }, {}, /unambiguous Gatus/],
      ['no mapped endpoint', w => { ksOf(w).status.inventory.entries.pop(); }, {}, /exactly one readable Gatus endpoint/],
      ['no Flux inventory', w => { delete ksOf(w).status.inventory; }, {}, /inventories must be complete/],
      ['no Helm inventory', w => { delete hrOf(w).status.inventory; }, {}, /inventories must be complete/],
      ['unreadable PVC list', w => { w.k8s.persistentvolumeclaims = 'FAIL'; }, {}, /persistentvolumeclaims|volume claims/],
      ['unreadable controller list', w => { w.k8s['daemonsets.apps'] = 'FAIL'; }, {}, /daemonsets|workload or storage lists/],
      ['Ceph incident', w => { w.k8s['cephclusters.ceph.rook.io'].items[0].status.ceph.health = 'HEALTH_WARN'; }, {}, /Ceph is not proved healthy/],
      ['PVC on the Deployment', w => { dOf(w).spec.template.spec.volumes = [{ name: 'data', persistentVolumeClaim: { claimName: 'data' } }]; }, {}, /durable state/],
      ['uncovered external storage', w => { dOf(w).spec.template.spec.volumes = [{ name: 'data', nfs: { server: 'fixture', path: '/data' } }]; }, {}, /unverifiable storage/],
      ['two workloads', w => { hrOf(w).status.inventory.entries.push({ id: 'fixture_second_apps_Deployment' }); }, {}, /exactly one Deployment/],
      ['another Flux object depends on the leaf', w => { w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items[0].spec.dependsOn = [{ namespace: 'fixture', name: 'leaf' }]; }, {}, /without downstream/],
      ['suspended night CronJob', w => { w.k8s['cronjobs@upgrade-agent'].items[0].spec.suspend = true; }, {}, /CronJob is suspended/],
      ['unreadable night CronJob', w => { w.k8s['cronjobs@upgrade-agent'] = 'FAIL'; }, {}, /controller state is unreadable/],
      ['unreadable history', w => { w.historyHiddenOnRead = true; }, {}, /history (?:is )?unreadable/],
      ['verifier history read failed after replay succeeded', w => { w.historyFailsAtRead = 2; }, {}, /rollback is unavailable/],
      ['unreadable claim', w => { w.claimUnreadable = true; }, {}, /rollback claim backend is unreadable/],
      ['malformed claim', w => { w.k8s.configmaps.items.push({ metadata: { name: 'upgrade-remediation-state', resourceVersion: '18' },
        data: { aaaaaaaaaaaa: '{broken' } }); }, {}, /rollback claim backend is unreadable/],
      ['denied claim update', w => { w.claimUnauthorized = true; }, {}, /cannot prove it can write the rollback claim/],
      ['existing revert PR', w => { w.revertApi[PILOT_REVERT_PULLS] = [{ number: 60234, state: 'closed' }]; }, {}, /revert PR destination is occupied/],
      ['existing revert branch', w => { w.revertApi[PILOT_REVERT_REFS] = [{ ref: `refs/heads/night/revert-${PILOT_PR}` }]; }, {}, /revert branch destination is occupied/],
      ['unreadable revert namespace', w => { w.revertApi[PILOT_REVERT_REFS] = null; }, {}, /revert branch destination is occupied or unreadable/],
    ];
    for (const [name, mutate, extra, reason] of matrix) {
      const w = pilotWorld(); mutate?.(w);
      const r = await tick(w, { ...PILOT_LIVE, ...extra });
      ok(r.merges.length === 0 && r.lockWrites.length === 0 && r.summary.pilot?.blockers.some(b => reason.test(b)),
        `OP1236 rejects ${name} before taking the lock`, JSON.stringify(r.summary.pilot));
    }
    for (const [name, change, reason] of [
      ['explicit hold at the pinned head', r => { r.night.manual_holds[PILOT_PR] = PILOT_HEAD; }, /manual hold/],
      ['explicit hold after the head moved', r => { r.night.manual_holds[PILOT_PR] = 'a'.repeat(40); }, /hold remains/],
      ['verdict writes disabled', r => { r.night.verify.write_history_events = false; }, /rollback is unavailable/],
      ['claim writes disabled', r => { r.night.claim.write = false; }, /rollback is unavailable/],
    ]) {
      const r = structuredClone(PILOT_RULES); change(r);
      const path = join(tmp, 'pilot-gate-rules.json'); writeFileSync(path, JSON.stringify(r));
      const t = await tick(pilotWorld(), { ...PILOT_LIVE, UPGRADE_RULES: path });
      ok(t.merges.length === 0 && t.lockWrites.length === 0 && reason.test(t.summary.why_none), `OP1236 rejects ${name}`, JSON.stringify(t.summary.pilot));
    }
    const late = await tick({ ...pilotWorld(), pilotHeadMovesOnRecheck: 'a'.repeat(40) }, PILOT_LIVE);
    ok(late.merges.length === 0 && late.summary.merge_step?.lane_refusals.some(b => /head is unavailable or moved/.test(b)) &&
      late.lock?.data?.holder === '', 'OP1236 refuses a move after selection and the first exact-head merge read', JSON.stringify(late.summary.merge_step));
    const race = await tick({ ...pilotWorld(), historyConflict: true }, PILOT_LIVE);
    ok(race.merges.length === 0 && race.summary.merge_step?.lane_refusals.some(b => /reservation could not be written/.test(b)),
      'OP1236 refuses a merge after a lost history CAS', JSON.stringify(race.summary.merge_step));
    const paused = await tick({ ...pilotWorld(), pauseAfterPilotReserve: true }, PILOT_LIVE);
    ok(paused.merges.length === 0 && paused.summary.merge_step?.pr_refusals.some(b => /paused at the merge call/.test(b)) &&
      History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc.meta.pilot?.state === 'no-merge',
    'OP1236 pauses an ordinary merge after reservation and keeps the spent slot', JSON.stringify(paused.summary.merge_step));
    const rehearsal = await tick(pilotWorld(), { ...PILOT_LIVE, UPGRADE_NIGHT_MODE: 'dryrun', UPGRADE_NIGHT_LIVE_CLASSES: '', UPGRADE_RULES: join(RES, 'upgrade-rules.json') });
    ok(rehearsal.merges.length === 0 && rehearsal.summary.pilot.app?.key === 'internal_fixture-leaf' &&
      rehearsal.summary.pilot.blockers.some(b => /rollback is unavailable/.test(b)) && rehearsal.summary.would_merge_broad?.pr === PILOT_PR,
      'OP1236 dry-run reports leaf and Gatus evidence along with its live blockers and legacy class result', JSON.stringify(rehearsal.summary.pilot));

    // OP1544: the pilot shadow through the real tick, as git ships it (dry-run, no pin, an empty
    // class list, verdict and claim writes off): each lane-A PR answered as live would with that
    // PR pinned at its head; would_merge is that rule; the broad comparison stays apart.
    const DRY = { GH_TOKEN_PERMISSIONS_FILE: pilotToken };
    const sh = (r, pr = PILOT_PR) => (r.summary.pilot_shadow || []).find(x => x.pr === pr) || {};
    const morningOf = r => { try { return JSON.parse(JSON.parse(r.writes.find(c => c.argv.includes('--field-manager=upgrade-night-summary') && JSON.parse(c.stdin).metadata.name === 'upgrade-lane-state').stdin).data.morning); } catch { return null; } };
    const writeShape = r => r.writes.map(c => `${c.cmd} ${c.argv.join(' ')}`);
    const chartRead = c => c.cmd === 'kubectl' && JSON.stringify(c.argv) === JSON.stringify(['get', SOURCE_KIND, '-n', 'fixture', '--field-selector', 'metadata.name=app-template', '-o', 'json']);
    const q = await tick(pilotWorld(), DRY);
    ok(q.status === 0 && sh(q).qualifies === true && sh(q).first_blocker === null && sh(q).head === PILOT_HEAD && q.summary.pilot_shadow_lane?.tick.length === 0,
      'OP1544: a qualifying update (one pin in one stateless leaf with one Gatus check) qualifies in the shadow', JSON.stringify({ s: q.summary.pilot_shadow, lane: q.summary.pilot_shadow_lane }));
    ok(q.summary.would_merge?.pr === PILOT_PR && q.summary.would_merge.live_class === M.PILOT_CLASS && q.summary.would_merge_broad?.pr === PILOT_PR && q.summary.why_none === null,
      'OP1544: so dry-run would_merge names it under the live rule, and the broad comparison agrees', JSON.stringify({ w: q.summary.would_merge, b: q.summary.would_merge_broad }));
    ok(['explicit UPGRADE_NIGHT_PILOT_PR', 'stateless-leaf class alone', 'rollback is unavailable'].every(t => q.summary.pilot_shadow_lane?.activation?.some(a => a.includes(t))) && q.summary.pilot_shadow_lane?.deep_checked === 1,
      'OP1544: what activation must still set is listed once for the lane (pin, class, verdict and claim writes)', JSON.stringify(q.summary.pilot_shadow_lane));
    ok(q.merges.length === 0 && q.calls.filter(c => c.cmd === 'gh' && !L.isReadOnlyCommand(c.cmd, c.argv)).every(isPrWrite) &&
      q.writes.filter(c => c.cmd === 'kubectl').every(c => ['create', 'replace', 'apply'].includes(c.argv[0])) && q.calls.some(chartRead) &&
      q.calls.some(c => c.cmd === 'gh' && c.argv.includes(`repos/${M.REPO}/commits/${PILOT_HEAD}`)), 'OP1544: the shadow read the exact head and the leaf chart source; the tick still made only its own writes and no merge');
    ok(q.evidence[0]?.would_merge === PILOT_PR && q.evidence[0].would_merge_broad === PILOT_PR && JSON.stringify(q.evidence[0].pilot_shadow?.qualifying) === `[${PILOT_PR}]` &&
      /would merge this tick \(live rule\): #60123 \(cluster-change\); broad class comparison: #60123/.test(q.stdout) && /upgrade-night dryrun: pilot shadow: 1 lane-A PR\(s\); qualifying #60123; lane: open/.test(q.stderr),
    'OP1544: the evidence line, stdout and the log say the same', JSON.stringify(q.evidence[0]?.pilot_shadow));
    const open = 'the rollback claim; what live writes and reads again once it holds the change lock';
    ok(q.summary.would_merge?.reason?.endsWith(`; not checked: ${open}; nothing was merged`) && q.evidence[0]?.pilot_shadow?.not_checked === open && q.summary.pilot_shadow_lane?.not_checked?.join('; ') === open,
      'OP1544: would_merge.reason, the evidence line and the state name the same two things a dry run cannot check', JSON.stringify({ why: q.summary.would_merge?.reason, line: q.evidence[0]?.pilot_shadow }));
    const qm = morningOf(q);
    ok(qm?.facts?.pilot_shadow?.some(x => x.pr === PILOT_PR && x.qualifies === true && x.qualified_head === PILOT_HEAD), 'OP1544: the morning facts carry the shadow\'s answer', JSON.stringify(qm?.facts?.pilot_shadow));
    // each refusal, through the tick: the PR's first blocker, and no would_merge under the live rule
    const variant = async (name, mutate, want) => {
      const w = pilotWorld(); mutate(w);
      const r = await tick(w, DRY);
      ok(r.status === 0 && sh(r).qualifies === false && want.test(sh(r).first_blocker || '') && r.summary.would_merge === null && r.merges.length === 0,
        `OP1544: the shadow refuses ${name}`, JSON.stringify({ s: sh(r), why: r.summary.why_none }));
      return r;
    };
    const noGatus = await variant('a leaf with no Gatus series', w => { w.pilotGatus = health(); }, /exactly one unambiguous Gatus series/);
    ok(JSON.stringify(writeShape(noGatus)) === JSON.stringify(writeShape(q)), 'OP1544: the shadow\'s answer changes no write: the same write calls with and without a qualifying PR', JSON.stringify(writeShape(noGatus)));
    await variant('a failing Gatus check', w => { w.pilotGatus = health(healthRow('0')); }, /no fresh passing sample/);
    await variant('an edit that is not one tag and digest pin', w => { w.commitFiles[PILOT_HEAD].files[0].additions = 2; }, /exact head must edit only one third-party tag and digest pin/);
    await variant('a Deployment with a persistent volume', w => {
      const pvc = { name: 'data', persistentVolumeClaim: { claimName: 'leaf-data' } };
      const d = w.k8s['deployments.apps'].items.find(x => x.metadata.name === 'leaf'); d.spec.template.spec = { ...d.spec.template.spec, volumes: [...d.spec.template.spec.volumes, pvc] };
      w.k8s['pods@fixture'].items[0].spec = { ...w.k8s['pods@fixture'].items[0].spec, volumes: [...w.k8s['pods@fixture'].items[0].spec.volumes, pvc] };
    }, /durable|backup/);
    await variant('a running image that is not the previous pin', w => { w.k8s['deployments.apps'].items.find(x => x.metadata.name === 'leaf').spec.template.spec.containers[0].image = `${IMAGE}:1.2.2@${OLD_DIGEST}`; }, /previous digest pin/);
    await variant('an occupied revert destination', w => { w.revertApi[PILOT_REVERT_PULLS] = [{ number: 1 }]; }, /revert PR destination is occupied/);
    {
      const w = pilotWorld(); w.prs[PILOT_PR].statusCheckRollup[0].conclusion = 'FAILURE';
      const r = await tick(w, DRY);
      ok(r.status === 0 && r.rec(PILOT_PR).lane !== 'LANE-A' && Array.isArray(r.summary.pilot_shadow) && !r.summary.pilot_shadow.some(x => x.pr === PILOT_PR) && r.summary.would_merge === null,
        'OP1544: a failed check at the exact head takes the PR out of lane A, so the shadow has no answer for it and would_merge stays empty', JSON.stringify({ lane: r.rec(PILOT_PR).lane, s: r.summary.pilot_shadow }));
    }
    const thrown = await variant('a check that throws (a malformed commit read)', w => { w.commitFiles[PILOT_HEAD] = { sha: PILOT_HEAD, parents: [{ sha: K8S0.sha }], files: [null] }; }, /^the shadow check failed: /);
    ok(thrown.evidence[0]?.state === 'written' && thrown.evidence[0].exit === 0 && JSON.stringify(writeShape(thrown)) === JSON.stringify(writeShape(q)) && thrown.summary.would_merge_broad?.pr === PILOT_PR,
      'OP1544: a shadow that throws inside never fails the tick: the same writes, exit 0, the broad comparison unchanged', JSON.stringify(thrown.evidence));
    // OP1558: a PR the lane sees for the first time is not in the history until this tick has
    // written it, so live cannot reserve the slot for it before the next tick
    {
      const unseen = () => { const w = pilotWorld(); w.historySeed.items = {}; w.historySeed.events = []; return w; };
      const why = 'ordinary upgrade held: the exact proposed change has no ready history item';
      const now = () => History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc;
      const d = await variant('a PR that has no history item yet', w => { Object.assign(w, unseen()); }, /^ordinary upgrade held: the exact proposed change has no ready history item$/), written = now();
      ok(d.summary.why_none === 'no lane-A PR passes the live rule (see pilot_shadow)' && d.evidence[0]?.would_merge === null && d.summary.history?.write === 'written', 'OP1558: the state and the evidence line name no PR, and that tick writes the item', JSON.stringify({ why: d.summary.why_none, h: d.summary.history?.write }));
      const l = await tick(unseen(), PILOT_LIVE), said = [...(l.summary.merge_step?.pr_refusals || []), ...(l.summary.merge_step?.lane_refusals || [])];
      ok(l.merges.length === 0 && said.includes(why), 'OP1558: live refuses the same tick in the same words, and merges nothing', JSON.stringify({ m: l.merges.length, said, step: l.summary.merge_step?.verdict }));
      const next = { ...pilotWorld(), historySeed: written };
      const d2 = await tick(next, DRY), l2 = await tick(next, PILOT_LIVE);
      ok(sh(d2).qualifies === true && d2.summary.would_merge?.pr === PILOT_PR && l2.merges.length === 1, 'OP1558: on the next tick both take it', JSON.stringify({ s: sh(d2), why: d2.summary.why_none, m: l2.merges.length }));
      const moved = pilotWorld(), [id] = Object.keys(moved.historySeed.items); moved.historySeed.items[id].type = 'minor';
      const d3 = await tick(moved, DRY), l3 = await tick(moved, PILOT_LIVE);
      ok(sh(d3).first_blocker === why && d3.summary.would_merge === null && l3.merges.length === 0, 'OP1558: an item that does not describe exactly this change is not ready, in dry run and live', JSON.stringify({ s: sh(d3), m: l3.merges.length }));
    }
    // the lane's conditions: the PR still qualifies, would_merge stays empty and says why
    const lanes = async (name, mutate, extra, want) => {
      const w = pilotWorld(); mutate(w);
      const r = await tick(w, { ...DRY, ...extra });
      ok(r.status === 0 && sh(r).qualifies === true && r.summary.would_merge === null && want.test(r.summary.why_none || '') && want.test(r.summary.pilot_shadow_lane?.tick?.[0] || ''),
        `OP1544: ${name} holds would_merge for the lane, not the PR`, JSON.stringify({ s: sh(r), why: r.summary.why_none, lane: r.summary.pilot_shadow_lane }));
    };
    await lanes('a suspended night CronJob', w => { w.k8s['cronjobs@upgrade-agent'].items[0].spec.suspend = true; }, {}, /night CronJob is suspended/);
    const LATE = '2026-11-02T12:00:00Z'; // 07:00 New York, after the merge window
    await lanes('a tick outside the merge window', w => { w.pilotGatus = health({ ...healthRow(), values: [[T(LATE) / 1000 - 30, '1']] }); }, { FAKE_NOW: LATE }, /^outside the merge window/);
    // live refuses both of these too: the first in the OP1236 matrix above, the second here
    await lanes('a verifier that did not complete (its history read failed)', w => { w.historyFailsAtRead = 2; }, {}, /^the verifier did not complete this tick$/);
    {
      const badRules = structuredClone(PILOT_RULES); badRules.night.verify.gatus_sample_max_age_seconds = 5;
      const file = join(tmp, 'pilot-bad-verify-rules.json'); writeFileSync(file, JSON.stringify(badRules));
      const r = await tick(pilotWorld(), { ...DRY, UPGRADE_RULES: file });
      const why = 'the verifier configuration (night.verify) is invalid';
      ok(r.status === 0 && r.summary.would_merge === null && r.summary.why_none === why && JSON.stringify(r.summary.pilot_shadow_lane?.tick) === JSON.stringify([why]) && r.evidence[0]?.pilot_shadow?.first_lane_blocker === why &&
        !r.summary.pilot_shadow_lane.activation.some(a => /rollback is unavailable/.test(a)),
      'OP1544: an invalid verifier configuration holds would_merge for the lane; with the writes on, activation does not list it', JSON.stringify({ why: r.summary.why_none, lane: r.summary.pilot_shadow_lane }));
      const l = await tick(pilotWorld(), { ...PILOT_LIVE, UPGRADE_RULES: file });
      ok(l.merges.length === 0 && l.lockWrites.length === 0 && /rollback is unavailable/.test(l.summary.why_none || ''), 'OP1544: and live refuses the same configuration', JSON.stringify(l.summary.pilot));
    }

    // Two qualifying updates in one tick, each a leaf of its own. #60123 is first in the live
    // order, so the dry-run merge step rehearses it and the shadow takes that answer; #60124 is
    // the one the shadow reads itself.
    const PR_B = 60124, HEAD_B = '6'.repeat(40), PATH_B = PILOT_PATH.replaceAll('leaf', 'leafb');
    const revertPulls = pr => PILOT_REVERT_PULLS.replace(String(PILOT_PR), String(pr));
    const twin = o => JSON.parse(JSON.stringify(o).replaceAll('leaf', 'leafb').replaceAll(String(PILOT_PR), String(PR_B)).replaceAll(PILOT_HEAD, HEAD_B)
      .replaceAll('fixture-pod', 'fixture-pod-b').replaceAll('fixture-deployment', 'fixture-deployment-b'));
    const pair = (mutate = () => {}) => {
      const w = pilotWorld(), k = w.k8s;
      w.prs[PR_B] = twin(w.prs[PILOT_PR]);
      w.list.unshift({ number: PR_B, author: { login: 'app/renovate' } }); // listed first, so the list order is not the pick order
      for (const kind of ['kustomizations.kustomize.toolkit.fluxcd.io', 'helmreleases.helm.toolkit.fluxcd.io', 'deployments.apps']) k[kind].items.push(twin(k[kind].items.at(-1)));
      k['pods@fixture'].items.push(twin(k['pods@fixture'].items[0]));
      w.pilotGatus = health(healthRow(), healthRow('1', 30, 'internal', 'fixture-leafb'));
      w.commitFiles[HEAD_B] = twin(w.commitFiles[PILOT_HEAD]);
      w.revertApi[revertPulls(PR_B)] = [];
      const item = History.laneItem(w.prs[PR_B], M.REPO, rules, PRIOR_AT);
      w.historySeed.items[item.id] = item.desc;
      w.historySeed.events.push(History.makeEvent({ item_id: item.id, type: 'observed', from: null, to: 'needed', at: PRIOR_AT, actor: { kind: 'lane' }, recorded_by: 'lane',
        carrier: { repo: M.REPO, pr: PR_B, head: HEAD_B }, lane: 'A-night', class: 'cluster-change', reason: 'isolated leaf fixture' }));
      mutate(w);
      return w;
    };
    const pinned = pr => (pr === PILOT_PR ? PILOT_LIVE : { ...PILOT_LIVE, UPGRADE_NIGHT_PILOT_PR: String(PR_B), UPGRADE_NIGHT_PILOT_HEAD: HEAD_B });
    const liveTick = (pr, mutate) => tick({ ...pair(mutate), pilotPr: pr }, pinned(pr));
    const refusalsOf = r => [...(r.summary.merge_step?.pr_refusals || []), ...(r.summary.merge_step?.lane_refusals || [])];
    const two = await tick(pair(), DRY);
    ok(two.status === 0 && sh(two).qualifies === true && sh(two, PR_B).qualifies === true && two.summary.would_merge?.pr === PILOT_PR && JSON.stringify(two.evidence[0]?.pilot_shadow?.qualifying) === `[${PILOT_PR},${PR_B}]` &&
      JSON.stringify(two.summary.pilot_shadow.map(x => x.pr)) === `[${PILOT_PR},${PR_B}]`,
    'OP1544: of two qualifying PRs would_merge names the first in the live order, not in the order GitHub listed them', JSON.stringify({ s: two.summary.pilot_shadow, w: two.summary.would_merge }));
    ok(two.summary.merge_step?.pr === PILOT_PR && [PILOT_PR, PR_B].every(n => two.calls.filter(c => c.cmd === 'gh' && c.argv[1] === 'view' && c.argv[2] === String(n) && c.argv.at(-1).includes('mergeStateStatus')).length === 1) &&
      JSON.stringify(writeShape(two).filter(x => !x.includes(`/issues/${PR_B}/comments `))) === JSON.stringify(writeShape(q)) && writeShape(two).length === writeShape(q).length + 1,
    'OP1544: each PR gets live\'s merge reads once (the first from the rehearsal); the second PR adds its own record comment and no other write', JSON.stringify(writeShape(two)));
    for (const pr of [PILOT_PR, PR_B]) {
      const l = await liveTick(pr);
      ok(l.merges.length === 1 && l.merges[0].argv[2] === String(pr), `OP1544: and live, pinned to #${pr}, merges it in the same world`, JSON.stringify({ p: l.summary.pilot, m: refusalsOf(l) }));
    }

    // THE NINE CASES of the independent review: what live's merge step refuses after the pilot
    // rule passed. One input, a dry tick and a live tick pinned to the same PR. The first PR is
    // answered from the rehearsal, the second by the shadow's own reads: both must say what live
    // says, and the untouched PR must stay the one would_merge names.
    const HELD = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'upgrade-change-lock', namespace: 'upgrade-agent', resourceVersion: '50' },
      data: { schema: M.LOCK_SCHEMA, holder: 'hand/fixture', purpose: 'a hand run', mode: 'live', pr: '1', taken_at: NOW, expires_at: '2026-11-02T08:00:00Z', phase: 'taken' } };
    const view = (w, pr, o) => { w.mergeViews = { ...w.mergeViews, [pr]: o }; };
    const cases = [ // name, the change for one PR, what both must say
      ['a PR that conflicts with main', (w, pr) => view(w, pr, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }), /CONFLICTING/],
      ['a merge state of BLOCKED', (w, pr) => view(w, pr, { mergeStateStatus: 'BLOCKED' }), /BLOCKED/],
      ['a head behind main', (w, pr) => { const sha = (pr === PR_B ? 'd' : 'c').repeat(40); w.mainNewest = { ...w.mainNewest, [pr === PR_B ? PATH_B : PILOT_PATH]: [{ sha, at: '2026-11-01T12:00:00Z' }] }; w.contains = { ...w.contains, [sha]: false }; }, /head is behind main/],
      ['a pending commit status', (w, pr) => w.prs[pr].statusCheckRollup.push({ __typename: 'StatusContext', context: 'ci/external', state: 'PENDING' }), /ci\/external/],
      ['a failed check outside the check map', (w, pr) => w.prs[pr].statusCheckRollup.push({ __typename: 'CheckRun', workflowName: 'Other', name: 'Other check', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: PRIOR_AT, completedAt: '2026-11-02T06:40:00Z' }), /Other check/],
      ['an unsigned commit', (w, pr) => { w.restCommits = { ...w.restCommits, [pr]: [{ sha: w.prs[pr].headRefOid, author: { login: 'renovate[bot]', type: 'Bot', id: 29139614 }, committer: { login: 'web-flow' }, commit: { verification: { verified: false, reason: 'unsigned' } } }] }; }, /not the Renovate app's .*unsigned/],
      ['a PR view that cannot be read', (w, pr) => view(w, pr, 'FAIL'), /^unreadable: the pull request \(gh pr view\)/],
    ];
    for (const [name, change, want] of cases) for (const [pr, other, path] of [[PILOT_PR, PR_B, 'from the rehearsal'], [PR_B, PILOT_PR, 'read by the shadow']]) {
      const d = await tick(pair(w => change(w, pr)), DRY), l = await liveTick(pr, w => change(w, pr));
      const why = sh(d, pr).first_blocker, says = refusalsOf(l).filter(x => want.test(x));
      ok(d.status === 0 && sh(d, pr).qualifies === false && want.test(why || '') && l.merges.length === 0 && says.some(x => x.slice(0, 200) === why),
        `OP1544: ${name} (${path}): the dry run refuses the PR in the words live refuses it with`, JSON.stringify({ dry: sh(d, pr), live: refusalsOf(l), pilot: l.summary.pilot?.blockers }));
      ok(sh(d, other).qualifies === true && d.summary.would_merge?.pr === other && d.merges.length === 0 && JSON.stringify(writeShape(d)) === JSON.stringify(writeShape(two)),
        `OP1544: ${name} (${path}): would_merge names the other PR, and no write is added`, JSON.stringify({ w: d.summary.would_merge, o: sh(d, other) }));
    }
    for (const [name, change, want] of [
      ['a held change lock', w => { w.lock = structuredClone(HELD); }, /^the change lock is held by hand\/fixture /],
      ['a shepherd Job that is running', w => { w.k8s['jobs@upgrade-agent'] = { items: [{ metadata: { name: 'upgrade-shepherd-29907120', labels: { 'app.kubernetes.io/controller': 'upgrade-shepherd' }, ownerReferences: [{ kind: 'CronJob', name: 'upgrade-shepherd' }] }, status: { active: 1, startTime: NOW } }] }; }, /^F4 .*upgrade-shepherd-29907120/],
    ]) {
      const d = await tick(pair(change), DRY), lanesWhy = d.summary.pilot_shadow_lane?.tick?.[0];
      const live = [await liveTick(PILOT_PR, change), await liveTick(PR_B, change)];
      ok(d.status === 0 && d.summary.would_merge === null && want.test(lanesWhy || '') && d.summary.why_none === lanesWhy && d.evidence[0]?.pilot_shadow?.first_lane_blocker === N.scrubEvidence(lanesWhy) && sh(d).qualifies === true && sh(d, PR_B).qualifies === true,
        `OP1544: ${name} is a condition of the tick: both PRs qualify, would_merge is empty and why_none says it`, JSON.stringify({ why: d.summary.why_none, lane: d.summary.pilot_shadow_lane, s: d.summary.pilot_shadow }));
      ok(live.every(l => l.merges.length === 0 && refusalsOf(l).some(x => x.slice(0, 200) === lanesWhy)), `OP1544: ${name}: live refuses with the same words, whichever PR is pinned`, JSON.stringify(live.map(refusalsOf)));
    }

    // the night's one attempt is used: the history holds both ways
    {
      const used = await liveTick(PILOT_PR), doc = History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc;
      const seeded = w => { w.historySeed = doc; w.commitFiles['f'.repeat(40)] = w.commitFiles[PILOT_HEAD]; }; // the first PR's merge commit, which does not reach the second
      const d = await tick(pair(seeded), DRY), l = await liveTick(PR_B, seeded);
      const why = 'ordinary upgrade held: the nightly pilot slot was already used';
      ok(used.merges.length === 1 && sh(d, PR_B).qualifies === true && d.summary.would_merge === null && d.summary.why_none === why && d.evidence[0]?.pilot_shadow?.first_lane_blocker === why && l.merges.length === 0 && l.summary.why_none === why,
        'OP1544: with the night\'s slot used, dry run and live both hold the tick with the history\'s words', JSON.stringify({ d: d.summary.why_none, l: l.summary.why_none, s: d.summary.pilot_shadow }));

      // rollback writes are counted: a live tick that owes this merge a revert, and whose first
      // revert write GitHub refuses (the stub answers no POST but a comment)
      const [id, { at }] = [doc.meta.pilot.item, doc.meta.pilot];
      const failed = structuredClone(doc), [cand] = Verify.candidatesOf(doc, { practice: false }).list;
      failed.events.push(History.makeEvent({ item_id: id, type: 'verification-failed', from: 'merged_unverified', to: 'failed', class: 'wrong-image', at, actor: { kind: 'lane' }, recorded_by: 'lane',
        attempt: cand.attempt, carrier: { repo: M.REPO, pr: PILOT_PR }, reason: 'fixture', evidence: { merge_commit: 'f'.repeat(40) } }));
      const owed = await liveTick(PILOT_PR, w => {
        w.historySeed = failed;
        w.revertApi[`repos/${M.REPO}/pulls/${PILOT_PR}`] = { number: PILOT_PR, title: 'fixture', state: 'closed', merged: true, merge_commit_sha: 'f'.repeat(40), base: { ref: 'main', repo: { full_name: M.REPO } } };
        w.revertApi[`repos/${M.REPO}/git/matching-refs/heads/night/revert-${PILOT_PR}`] = [];
        w.revertApi[`repos/${M.REPO}/git/ref/heads/main`] = { object: { sha: 'f'.repeat(40) } };
      });
      const posts = owed.ghWrites.filter(c => c.argv[3] === `repos/${M.REPO}/git/trees`).length, by = owed.summary.github_writes_by_kind;
      ok(posts === 1 && owed.summary.revert?.outcome === 'write-stopped' && by?.rollback === 1 && owed.evidence[0]?.github_writes_by_kind?.rollback === 1 && Object.values(by).reduce((a, b) => a + b, 0) === owed.summary.github_writes && owed.summary.github_writes === owed.ghWrites.length,
        'OP1544: a revert\'s write counts under rollback, in the state and in the evidence line', JSON.stringify({ by, n: owed.summary.github_writes, r: owed.summary.revert, w: owed.ghWrites.map(c => c.argv.slice(2, 4)) }));
    }

    // slow reads (no real waiting: FAKE_SLOW_READS in test-fake-clock.mjs). The shadow ends inside
    // its 30 s, the PR reads as not checked rather than as refused, and the tick writes its state.
    const slowTick = async (name, reads, wantReads) => {
      const r = await tick(pilotWorld(), { ...DRY, FAKE_SLOW_READS: JSON.stringify(reads) });
      const all = r.stderr.split('\n').filter(l => l.startsWith('fake-slow-read ')).map(l => JSON.parse(l.slice(15)));
      const mine = all.slice(all.findIndex(x => x.what.includes('cronjobs -n upgrade-agent'))), used = mine.length ? mine.at(-1).to - mine[0].from : null;
      ok(mine.length === wantReads && used === N.SHADOW_LIMITS.budget_ms, `OP1544: ${name}: the shadow's reads end at its 30 s budget`, JSON.stringify(mine));
      ok(r.status === 0 && r.evidence[0]?.state === 'written' && r.evidence[0].exit === 0 && JSON.stringify(writeShape(r)) === JSON.stringify(writeShape(q)) && r.summary.would_merge_broad?.pr === PILOT_PR,
        `OP1544: ${name}: the tick still writes its state and everything else it writes`, JSON.stringify(r.evidence));
      ok(sh(r).qualifies === false && sh(r).first_blocker === 'not checked: the shadow time budget is used this tick' && sh(r).blockers === 1 && r.summary.would_merge === null,
        `OP1544: ${name}: the PR reads as not checked, not as refused by a rule`, JSON.stringify(sh(r)));
      ok(JSON.stringify(r.summary.pilot_shadow_lane?.unchecked) === `[${PILOT_PR}]` && r.evidence[0].pilot_shadow?.checked === 0 && r.evidence[0].pilot_shadow.unchecked === 1 && (r.summary.pilot_shadow_lane.tick.length > 0 || /1 of 1 not checked this tick/.test(r.summary.why_none)),
        `OP1544: ${name}: the state and the line count it as not checked`, JSON.stringify({ lane: r.summary.pilot_shadow_lane, why: r.summary.why_none, line: r.evidence[0].pilot_shadow }));
    };
    const HEAD_READ = `gh api repos/${M.REPO}/commits/${PILOT_HEAD}`;
    await slowTick('every shadow read hangs', [['cronjobs -n upgrade-agent', 120e3], [HEAD_READ, 120e3], [SOURCE_KIND, 120e3], ['gatus_results_endpoint_success', 120e3], ['night%2Frevert-', 120e3], ['matching-refs', 120e3]], 2);
    await slowTick('two slow reads, then Gatus hangs', [['cronjobs -n upgrade-agent', 10e3], [HEAD_READ, 10e3], ['gatus_results_endpoint_success', 120e3]], 3);
  });

  // OP1544: every read of the shadow is bounded by what is left of its budget, whichever one is
  // slow. In process, with an injected clock: a full qualifying PR whose namespace the tick has
  // not read, so the namespace facts are read by the shadow as well.
  await part(4, 'the time budget of the shadow (OP1544)', async () => {
    const w = pilotWorld(), fill = l => ({ items: l.items.map(fillSettled) });
    const ks = fill(w.k8s['kustomizations.kustomize.toolkit.fluxcd.io']), hr = fill(w.k8s['helmreleases.helm.toolkit.fluxcd.io']);
    const initial = { ks, hr, rs: w.k8s['replicationsources.volsync.backube'], ceph: w.k8s['cephclusters.ceph.rook.io'], backups: w.k8s['backups.postgresql.cnpg.io'], schedules: w.k8s['scheduledbackups.postgresql.cnpg.io'],
      controllers: Object.fromEntries(Object.values(M.CONTROLLERS).map(plural => [plural, w.k8s[`${plural}.apps`]])) };
    const rec = { pr: PILOT_PR, head: PILOT_HEAD, lane: 'LANE-A', class: 'cluster-change', cluster_effect: 'immediate', commit_count: 1, targets: [dirname(dirname(PILOT_PATH))], files: [PILOT_PATH],
      cluster_wide: [], via_components: [], own_images: [], backup: { stateful: false }, gates: { blockers: [] }, package: IMAGE, packages: [{ name: IMAGE, from: '1.2.3', to: '1.2.4' }], update_type: 'patch' };
    const answers = [ // in the order the shadow asks
      ['the night CronJob', 'get cronjobs -n upgrade-agent', w.k8s['cronjobs@upgrade-agent']],
      ['the head commit', `/commits/${PILOT_HEAD}`, w.commitFiles[PILOT_HEAD]],
      ['the chart source', `get ${SOURCE_KIND} -n fixture`, w.k8s[`${SOURCE_KIND}@fixture`]],
      ['pods', 'get pods -n fixture', w.k8s['pods@fixture']], ['CronJobs', 'get cronjobs -n fixture', { items: [] }], ['Jobs', 'get jobs -n fixture', { items: [] }],
      ['volume claims', 'get persistentvolumeclaims -n fixture', { items: [] }],
      ['Gatus', 'gatus_results_endpoint_success', w.pilotGatus],
      ['the revert PR', '/pulls?', []], ['the revert branch', '/matching-refs/', []],
      // live's merge step: evaluate(), then the settle gate
      ['the PR', 'pr view', { ...w.prs[PILOT_PR], author: { login: 'app/renovate', is_bot: true }, isCrossRepository: false, state: 'OPEN', baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }],
      ['the PR commits', `/pulls/${PILOT_PR}/commits`, [{ sha: PILOT_HEAD, author: { login: 'renovate[bot]', type: 'Bot', id: 29139614 }, committer: { login: 'web-flow', type: 'User', id: 19864447 }, commit: { verification: { verified: true, reason: 'valid' } } }]],
      ['main since the checks', '&since=', []], ['main at the file', '/commits?sha=main&path', [{ sha: K8S0.sha, commit: { committer: { date: PRIOR_AT } } }]],
      ['the head against main', `/compare/${PILOT_HEAD}...`, { ahead_by: 0 }],
      ['Kustomizations', 'get kustomizations.', ks], ['HelmReleases', 'get helmreleases.', hr], ['the Flux source', 'get gitrepositories.', w.k8s['gitrepositories.source.toolkit.fluxcd.io']],
      ['main against the Flux source', '...main', { status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0, commits: [] }],
      ...['deployments', 'statefulsets', 'daemonsets'].map(kind => [kind, `get ${kind}.apps`, w.k8s[`${kind}.apps`]]),
    ];
    const shadowWith = async (need, { answer = {}, ...o } = {}) => {
      let at = 0.4; // the real clock gives fractions; a time limit must be a whole number
      const seen = [];
      const read = (line, limit) => {
        const i = answers.findIndex(([, text]) => line.includes(text));
        if (i < 0) throw new Error(`unexpected read ${line}`);
        const left = N.SHADOW_LIMITS.budget_ms - at, ms = need(i);
        seen.push({ what: answers[i][0], limit, bounded: Number.isInteger(limit) && limit >= 1 && limit <= left });
        at += Math.min(ms, limit);
        return ms > limit ? null : answer[answers[i][0]]?.(seen.filter(x => x.what === answers[i][0]).length) ?? answers[i][2];
      };
      const run = (cmd, argv, o = {}) => { const a = read(argv.join(' '), o.timeoutMs ?? L.READ_TIMEOUT_MS); return a === null ? null : JSON.stringify(a); };
      const out = await N.pilotShadow({ lanes: [rec], scopes: new Map([[PILOT_PR, M.settleScope(rec, ks, hr)]]), initial, snapshot: null, V: Verify, H: { pilotHistoryRefusal: () => null }, C: null, rules, run, clock: () => T(NOW),
        nsFacts: (ns, get) => ({ pods: get(['pods', '-n', ns]), cronjobs: get(['cronjobs', '-n', ns]), jobs: get(['jobs', '-n', ns]), pvcs: get(['persistentvolumeclaims', '-n', ns]) }),
        token: null, write: false, liveClasses: [], verifier: { completed: true }, factsByPr: new Map([[PILOT_PR, { checks: L.expectedChecks([PILOT_PATH], rules).expected.map(({ workflow, check }) => ({ workflow, name: check, status: 'COMPLETED', conclusion: 'SUCCESS', started_at: PRIOR_AT, completed_at: '2026-11-02T06:40:00Z' })) }]]),
        holdRules: [], getJson: async (url, timeoutMs = 15e3) => read(url, timeoutMs), prom: 'http://prometheus.invalid', spent: () => at,
        rereadPause: ms => { seen.push({ what: 'pause', limit: ms, bounded: at + ms < N.SHADOW_LIMITS.budget_ms }); at += ms; }, ...o });
      return { ...out.prs.find(x => x.pr === PILOT_PR), tick: out.lane.tick, unchecked: out.lane.unchecked, seen, at };
    };
    const quick = await shadowWith(() => 100);
    ok(quick.qualifies && quick.tick.length === 0 && quick.seen.map(x => x.what).join() === answers.map(([name]) => name).join() && quick.seen.every(x => x.bounded),
      'OP1544: with quick reads the PR qualifies, and the shadow made each of its reads once, all bounded', JSON.stringify(quick));
    for (const [i, [name]] of answers.entries()) {
      const r = await shadowWith(n => (n === i ? 120e3 : 1200));
      ok(r.at <= N.SHADOW_LIMITS.budget_ms && r.seen.some(x => x.what === name) && r.seen.every(x => x.bounded) && (i === 0 ? r.tick.length === 1 : !r.qualifies),
        `OP1544: ${name} hangs: the shadow ends inside its budget, every time limit a whole number within what is left`, JSON.stringify({ at: r.at, seen: r.seen, why: r.first_blocker }));
    }
    const pinHeld = await shadowWith(() => 100, { holdRules: [{ matchPackageNames: [IMAGE], allowedVersions: '<1.2.4', description: 'fixture hold' }] });
    ok(!pinHeld.qualifies && pinHeld.first_blocker === 'the pinned image tag is held: 1.2.4 is outside <1.2.4', 'OP1544: a hold on the pinned tag refuses the PR (the classifier may see only a digest)', JSON.stringify(pinHeld));
    // the settle gate is asked again, for this PR's own target, on facts read now
    const second = await shadowWith(() => 100, { lanes: [{ ...rec, pr: 60001, gates: { blockers: ['settle gate: held'] } }, rec] });
    ok(second.qualifies, 'OP1544: a PR that is not first in the order is judged on its own target at the settle gate', JSON.stringify(second));
    const moving = await shadowWith(() => 100, { answer: { Kustomizations: () => ({ items: ks.items.map(k => (k.metadata.name === 'leaf' ? { ...k, metadata: { ...k.metadata, generation: 9 } } : k)) }) } });
    ok(!moving.qualifies && /^settle gate: F2 .*fixture\/leaf/.test(moving.first_blocker || ''), 'OP1544: a target that began to change since the tick\'s gates is refused at the settle gate, as in live', JSON.stringify(moving));
    // GitHub has not computed the mergeability yet: the shadow waits as live does, when it fits
    const pending = { 'the PR': n => (n < 3 ? { ...answers.find(([name]) => name === 'the PR')[2], mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' } : undefined) };
    const waited = await shadowWith(() => 100, { answer: pending });
    ok(waited.qualifies && waited.seen.filter(x => x.what === 'pause').map(x => x.limit).join() === '2000,4000' && waited.seen.every(x => x.bounded), 'OP1544: while GitHub computes the mergeability the shadow reads again after 2 s and 4 s, as live does', JSON.stringify(waited));
    const cannotWait = await shadowWith(() => 2300, { answer: pending });
    ok(cannotWait.at <= N.SHADOW_LIMITS.budget_ms && cannotWait.seen.every(x => x.bounded) && cannotWait.first_blocker === 'not checked: the shadow time budget is used this tick' && cannotWait.blockers === 1 && cannotWait.unchecked.join() === String(PILOT_PR),
      'OP1544: a wait that does not fit in the budget is not made, and the PR reads as not checked', JSON.stringify(cannotWait));
    const worn = await shadowWith(() => 4e3);
    ok(worn.at <= N.SHADOW_LIMITS.budget_ms && worn.seen.at(-1).limit < 4e3 && worn.first_blocker === 'not checked: the shadow time budget is used this tick' && worn.blockers === 1,
      'OP1544: reads that are all slow use the budget up: the last one is cut to what is left, and the PR reads as not checked', JSON.stringify(worn));
    ok(/nsFacts: \(ns, get\) => nsCache\.get\(ns\) \?\? readNs\(ns, get\), snapshot/.test(night) && !/\bkget\(/.test(/const readNs = .*/.exec(night)?.[0] || 'kget('),
      'OP1544 (static): the tick gives the shadow a namespace reader that reads only through the bounded reader it is handed');
  });

  // OP1245: reproduce abandoned pilot attempts with a fake clock and API.
  await part(4, 'abandoned pilot attempts (OP1245)', async () => {
    const historyNow = () => History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc;
    const ready = { id: `PR_fixture_${PILOT_PR}`, number: PILOT_PR, state: 'OPEN', merged: false, mergedAt: null,
      baseRefName: 'main', headRefOid: PILOT_HEAD, repository: { nameWithOwner: M.REPO }, headRepository: { nameWithOwner: M.REPO },
      autoMergeRequest: null, isInMergeQueue: false, mergeQueueEntry: null };
    const later = ms => new Date(T(NOW) + ms).toISOString();
    const crashed = await tick({ ...pilotWorld(), killBeforePilotReserve: true }, PILOT_LIVE);
    const preCall = historyNow();
    ok(crashed.status === null && crashed.merges.length === 0 && crashed.lock?.data.phase === 'taken' && !preCall.meta.pilot,
      'OP1245 worker death before reservation leaves only the short pre-call lease and no GitHub merge');
    const afterLease = 601e3;
    const retryWorld = { ...pilotWorld(), lock: crashed.lock, historySeed: preCall, pilotMergedAt: later(afterLease),
      pilotGatus: health(healthRow('1', 30 - afterLease / 1000)) };
    const orphan = structuredClone(retryWorld);
    orphan.lock.data.phase = 'merging';
    const noProof = await tick(orphan, { ...PILOT_LIVE, FAKE_NOW: later(afterLease) });
    ok(noProof.merges.length === 0 && noProof.lockWrites.length === 0 && /needs a proved outcome/.test(noProof.summary.change_lock.why),
      'OP1245 an expired legacy merging lease without matching proof cannot be taken over on absence alone');
    const DRY = { GH_TOKEN_PERMISSIONS_FILE: pilotToken };
    const noProofDry = await tick(orphan, { ...DRY, FAKE_NOW: later(afterLease) });
    ok(noProofDry.summary.would_merge === null && noProofDry.summary.why_none === noProof.summary.change_lock.why && noProofDry.lockWrites.length === 0 && noProofDry.summary.pilot_shadow?.[0]?.qualifies === true,
      'OP1544: a dry run holds the tick for that lock in live\'s words, and leaves it alone', JSON.stringify({ why: noProofDry.summary.why_none, s: noProofDry.summary.pilot_shadow }));
    // OP1558: a local run takes no lock, so it never asked what that expired lock did
    const said = r => ({ would: r.evidence[0]?.would_merge, why: r.evidence[0]?.why_none, lane: r.evidence[0]?.pilot_shadow?.first_lane_blocker, writes: r.writes.length, exit: r.status });
    const unproved = 'the expired live change lock still needs a proved outcome from history';
    const refusedLocally = r => { const s = said(r); return s.exit === 0 && s.writes === 0 && s.would === null && s.why === unproved && s.lane === unproved && /would merge this tick \(live rule\): none/.test(r.stdout); };
    const noProofLocal = await tick(orphan, { ...DRY, FAKE_NOW: later(afterLease) }, []);
    ok(refusedLocally(noProofLocal), 'OP1558: a local run (no --write-state) refuses that expired lock too, in live\'s words', JSON.stringify({ ...said(noProofLocal), out: noProofLocal.stdout.split('\n').filter(l => /would merge/.test(l)) }));
    const taken = await tick(retryWorld, { ...DRY, FAKE_NOW: later(afterLease) }, []);
    ok(said(taken).would === PILOT_PR && said(taken).lane === null, 'OP1558: an expired lock that never came to a merge needs no proof: a local run still names the PR', JSON.stringify(said(taken)));
    const retry = await tick(retryWorld, { ...PILOT_LIVE, FAKE_NOW: later(afterLease) });
    ok(retry.merges.length === 1 && retry.summary.change_lock.took_over_phase === 'taken' && historyNow().meta.pilot?.state === 'merged',
      'OP1245 the expired pre-call lease can be taken over because no slot was reserved and no merge could have started');

    const lost = await tick({ ...pilotWorld(), mergeKilled: true }, PILOT_LIVE);
    const reserved = historyNow();
    const sameWorld = { ...pilotWorld(), lock: lost.lock, historySeed: reserved, pilotQueue: ready };
    const afterDeadline = later(480e3);
    const reconciled = await tick(sameWorld, { ...PILOT_LIVE, FAKE_NOW: afterDeadline });
    const noMerge = historyNow();
    ok(lost.summary.merge_step.verdict === 'merge-unknown' && reconciled.merges.length === 0 && reconciled.lockWrites.length === 0 &&
      noMerge.meta.pilot?.state === 'no-merge' && reconciled.summary.history?.write === 'written',
    'OP1245 a later tick records the exact unmerged result at the ledger version while preserving the lock');
    const sameNight = await tick({ ...sameWorld, historySeed: noMerge }, { ...PILOT_LIVE, FAKE_NOW: afterDeadline });
    ok(sameNight.merges.length === 0 && sameNight.lockWrites.length === 0 && /already used/.test(sameNight.summary.why_none),
      'OP1245 reconciliation cannot reopen the local night slot');

    // Place the abandoned attempt on the previous local night, while the candidate's
    // current health and checks stay fresh at this tick's wall clock.
    const priorWorld = { ...pilotWorld(), lock: structuredClone(lost.lock), historySeed: structuredClone(reserved) };
    const older = at => new Date(T(at) - 86400e3).toISOString();
    const priorSlot = priorWorld.historySeed.meta.pilot;
    for (const key of ['at', 'deadline']) priorSlot[key] = older(priorSlot[key]);
    priorWorld.historySeed.items[priorSlot.item].pilot.app.sample_at -= 86400e3;
    for (const key of ['taken_at', 'expires_at', 'merge_started_at', 'merged_at', 'pilot_reservation_at']) {
      priorWorld.lock.data[key] = older(priorWorld.lock.data[key]);
    }
    const denied = await tick(priorWorld, PILOT_LIVE);
    ok(denied.merges.length === 0 && denied.lockWrites.length === 0 && historyNow().meta.pilot?.state === 'reserved',
      'OP1245 a denied queue read leaves the previous night slot and expired unknown lock held');
    const proved = await tick({ ...priorWorld, pilotQueue: ready }, PILOT_LIVE);
    const provedDoc = historyNow();
    ok(proved.merges.length === 0 && provedDoc.meta.pilot?.state === 'no-merge',
      'OP1245 exact unmerged proof becomes durable before a later tick can attempt a merge');
    const nextNight = await tick({ ...priorWorld, historySeed: provedDoc }, PILOT_LIVE);
    ok(nextNight.merges.length === 1 && nextNight.summary.change_lock.took_over_phase === 'merge-unknown',
      'OP1245 on the next night a matching durable outcome permits takeover of the expired unknown lock');
    const nextDry = await tick({ ...priorWorld, historySeed: provedDoc }, DRY);
    ok(nextDry.summary.would_merge?.pr === PILOT_PR && nextDry.lockWrites.length === 0 && nextDry.summary.change_lock.outcome === 'not-taken' && nextDry.summary.pilot_shadow_lane.tick.length === 0,
      'OP1544: a dry run leaves that lock alone too, and says that live would merge: history has the proof', JSON.stringify({ w: nextDry.summary.would_merge, why: nextDry.summary.why_none, lane: nextDry.summary.pilot_shadow_lane }));
    const provedLocal = await tick({ ...priorWorld, historySeed: provedDoc }, DRY, []);
    ok(said(provedLocal).would === PILOT_PR && said(provedLocal).lane === null && provedLocal.writes.length === 0, 'OP1558: and names the PR when history has the proof', JSON.stringify(said(provedLocal)));
    const mismatched = structuredClone(priorWorld);
    mismatched.lock.data.pilot_reservation_at = older(priorSlot.at);
    const unmatched = await tick({ ...mismatched, historySeed: provedDoc }, PILOT_LIVE);
    ok(unmatched.merges.length === 0 && unmatched.lockWrites.length === 0 && /needs a proved outcome/.test(unmatched.summary.change_lock.why),
      'OP1245 the same PR and SHA on an unrelated reservation cannot release the expired lock');
    const unknownLocal = await tick({ ...mismatched, historySeed: provedDoc }, DRY, []);
    ok(mismatched.lock.data.phase === 'merge-unknown' && refusedLocally(unknownLocal), 'OP1558: a local run refuses an expired lock in phase merge-unknown when history has no proof for it', JSON.stringify(said(unknownLocal)));
  });

  // OP1575: the history of a full lane is at its limit after every night. The live pilot must
  // still be able to reserve its slot in it, and keep every proof through the trim that follows.
  await part(4, 'a history at its limit (OP1575)', async () => {
    const { max_bytes: max, reserve_bytes: reserve = 0 } = rules.night.history, since = '2026-08-20T06:00:00Z'; // ends before this tick
    const seed = pilotWorld().historySeed, [pilotItem] = Object.keys(seed.items);
    const bytesNow = () => History.sizeOf(JSON.parse(readFileSync(historyFile, 'utf8')));
    const ledgerWrites = r => r.writes.filter(x => x.argv.includes('--field-manager=upgrade-night-history')).map(x => JSON.parse(x.stdin)).map(m => ({ bytes: History.sizeOf(m), slot: JSON.parse(m.data.meta).pilot?.state ?? null }));
    // the made-up merges are older than the verifier, so none of them waits for a verdict (OP556)
    const verifierSince = { mainNewest: { 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-verify.mjs': [{ sha: '6'.repeat(40), at: '2026-11-01T00:00:00Z' }] } };
    const full = await tick({ ...pilotWorld(), ...verifierSince, historySeed: fillHistory(History, seed, max, since) }, PILOT_LIVE);
    const doc = History.parseDoc(JSON.parse(readFileSync(historyFile, 'utf8'))).doc, w = ledgerWrites(full);
    ok(full.status === 0 && full.merges.length === 1 && full.summary.merge_step?.verdict === 'merged' && w[0]?.slot === 'reserved' && w[0].bytes > max && w[0].bytes <= max + reserve,
      'OP1575: a live tick whose history is at its limit reserves the slot and merges', JSON.stringify({ exit: full.status, v: full.summary.merge_step?.verdict, why: full.summary.merge_step?.lane_refusals, w }));
    ok(w.at(-1)?.slot === 'merged' && bytesNow() <= max && doc.meta.pilot?.state === 'merged' && doc.items[pilotItem]?.pilot?.pr === PILOT_PR && History.replay(doc).items.get(pilotItem)?.item.rollback?.sha === 'f'.repeat(40) && doc.meta.rotation?.dropped > 0,
      'OP1575: the same tick trims the history back under max_bytes and keeps the slot, its proof and the merge', JSON.stringify({ w, now: bytesNow(), rotation: doc.meta.rotation }));
    const none = await tick({ ...pilotWorld(), ...verifierSince, historySeed: fillHistory(History, seed, max + reserve - 100, since) }, PILOT_LIVE);
    ok(none.status === 0 && none.merges.length === 0 && /the pilot proof cannot be recorded in history/.test((none.summary.merge_step?.lane_refusals || []).join()) && bytesNow() <= max && !/pilot/.test(readFileSync(historyFile, 'utf8')),
      'OP1575: with the reserve used up as well the live tick refuses, reserves nothing, and trims', JSON.stringify({ why: none.summary.merge_step?.lane_refusals, now: bytesNow() }));
  });

  // ── the independent review of PR 4827: each guard has a test that fails without it ──
  await part(4, 'the review of PR 4827', async () => {
    const head = PILOT_HEAD;
    const LIVE = PILOT_LIVE;
    const ms = r => r.summary.merge_step || {};
    const refs = r => [...(ms(r).pr_refusals || []), ...(ms(r).lane_refusals || [])].join(' | ');
    // finding 1: a pause set after the lock take (here from the second read on) stops the merge
    const w1 = pilotWorld(); w1.pauseFromRead = 2; w1.pauseFromReadValue = 'tom 02:03';
    const r1 = await tick(w1, LIVE);
    ok(r1.merges.length === 0 && /paused just before the merge call: data\.pause is set/.test(refs(r1)) && r1.lock?.data?.holder === '' && r1.lockWrites.length === 2, 'finding 1: a pause set after the lock take stops the merge (re-read just before the call); lock released', `merges=${r1.merges.length} ${refs(r1)}`);
    const w1u = pilotWorld(); w1u.pauseFailFromRead = 2;
    const r1u = await tick(w1u, LIVE);
    ok(r1u.merges.length === 0 && /unreadable: data\.pause on upgrade-lane-state \(just before the merge call\)/.test(refs(r1u)), 'finding 1: a pause that cannot be read just before the call refuses', refs(r1u));
    const last = pilotWorld(); last.pauseFromRead = 4; last.pauseFromReadValue = 'set after the merging lock write';
    const lastResult = await tick(last, LIVE);
    ok(lastResult.merges.length === 0 && lastResult.ghWrites.length === 0 && /paused at the merge call/.test(refs(lastResult)) &&
      lastResult.lock?.data?.holder === '' && lastResult.lockWrites.some(c => JSON.parse(c.stdin).data.phase === 'merging'),
    'OP754: pause after the final shepherd read prevents the call and releases the merging lock', refs(lastResult));
    // finding 8: the window, through the tick (the tick's own gate)
    const r8 = await tick(pilotWorld(), { ...LIVE, FAKE_NOW: '2026-11-02T10:00:00Z' });
    ok(r8.status === 0 && r8.merges.length === 0 && /outside the merge window \(01:30-04:45 America\/New_York, now 05:00\)/.test(r8.rec(PILOT_PR).gates?.blockers?.join(' ') || '') && ms(r8).verdict === 'not-run', 'finding 8: live, a perfect PR outside the merge window (05:00 New York) is not merged', `${JSON.stringify(r8.rec(PILOT_PR).gates?.blockers)} ${ms(r8).verdict}`);
    // finding 3: the post-merge lease is written before the call
    const r3 = await tick(pilotWorld(), LIVE);
    ok(r3.merges.length === 1 && r3.atMerge?.data?.phase === 'merging' && Date.parse(r3.atMerge.data.expires_at) - Date.parse(NOW) === 14400e3 && r3.atMerge.data.holder === r3.summary.change_lock?.holder, 'finding 3: at the moment of the merge call the lock already holds phase merging with the 4h lease', JSON.stringify(r3.atMerge?.data));
    const w3 = pilotWorld(); w3.mergeKilled = true;
    const r3k = await tick(w3, LIVE);
    ok(r3k.merges.length === 1 && ms(r3k).verdict === 'merge-unknown' && /exit null: no exit status \(SIGKILL\)/.test(ms(r3k).merge_call) && r3k.lock?.data?.holder && r3k.lock.data.phase === 'merge-unknown' && Date.parse(r3k.lock.data.expires_at) - Date.parse(NOW) === 14400e3, 'finding 3: a merge call with no exit status (killed) is merge-unknown and keeps the 4h hold, though the PR reads OPEN', `${ms(r3k).verdict} ${ms(r3k).merge_call} ${JSON.stringify(r3k.lock?.data)}`);
    // finding 5: identity, through the tick
    const w5 = pilotWorld(); w5.mergeViews = { [PILOT_PR]: { author: { login: 'app/renovate', is_bot: false } } };
    ok(/opened by app\/renovate \(is_bot false\), not the Renovate app/.test(refs(await tick(w5, LIVE))), 'finding 5: a PR author that is not a bot is refused');
    const w5b = pilotWorld(); w5b.mergeViews = { [PILOT_PR]: { isCrossRepository: true } };
    ok(/a pull request from another repository/.test(refs(await tick(w5b, LIVE))), 'finding 5: a cross-repository PR is refused');
    const w5c = pilotWorld(); w5c.restCommits = { [PILOT_PR]: [{ sha: head, author: { login: 'renovate[bot]', type: 'Bot', id: 29139614 }, committer: { login: 'thaynes43', type: 'User', id: 1 }, commit: { verification: { verified: false, reason: 'unsigned' } } }] };
    const r5c = await tick(w5c, LIVE);
    ok(r5c.merges.length === 0 && new RegExp(`commit ${head.slice(0, 8)} is not the Renovate app's \\(author renovate\\[bot\\]/Bot/29139614, committer thaynes43, signature unsigned\\)`).test(refs(r5c)), 'finding 5: a commit Renovate did not commit and sign through GitHub is refused', refs(r5c));
    // finding 6: live mode refuses a pinned clock
    const r6 = await tick(pilotWorld(), LIVE, ['--write-state'], { keepNow: true });
    ok(r6.status === 3 && /REFUSED: UPGRADE_NIGHT_NOW is set \(a test clock\) in live mode/.test(r6.stderr) && r6.calls.length === 0, 'finding 6: live mode with UPGRADE_NIGHT_NOW set exits 3 before any command', `exit ${r6.status} ${r6.calls.length} calls`);
  });

  // ── second round of the independent review (LOW findings) ─────────────────────
  await part(4, 'the second review of PR 4827', async () => {
    // 1: taking over an expired merging or merge-unknown lock records that phase, and the
    // release keeps it, so a merge left unknown stays visible
    const wt = baseWorld([4662]);
    wt.lock = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'upgrade-change-lock', namespace: 'upgrade-agent', resourceVersion: '77' }, data: { holder: 'upgrade-night/old/3', phase: 'merge-unknown', expires_at: '2026-11-02T06:00:00Z' } };
    const rt = await tick(wt);
    ok(rt.summary.change_lock?.took_over_phase === 'merge-unknown' && rt.summary.change_lock?.took_over_from === 'upgrade-night/old/3' && JSON.parse(rt.lockWrites[0].stdin).data.took_over_phase === 'merge-unknown', 'round 2, finding 1: the take over an expired merge-unknown lock records took_over_phase, in the lock and in upgrade-lane-state', JSON.stringify(rt.summary.change_lock));
    ok(rt.lock?.data?.phase === 'released' && rt.lock.data.last_took_over_phase === 'merge-unknown' && rt.lock.data.last_took_over_from === 'upgrade-night/old/3' && /took over upgrade-night\/old\/3, phase merge-unknown/.test(rt.stderr), 'round 2, finding 1: after the release the lock still says a merge-unknown lease was taken over, and the log says so', JSON.stringify(rt.lock?.data));
    // 2: UPGRADE_NIGHT_NOW is refused with --write-state (dry-run too); a local read-only run keeps it
    const r2 = await tick(baseWorld([4477]), {}, ['--write-state'], { keepNow: true });
    ok(r2.status === 3 && /REFUSED: UPGRADE_NIGHT_NOW is set \(a test clock\) with --write-state/.test(r2.stderr) && r2.calls.length === 0, 'round 2, finding 2: dry-run with --write-state and UPGRADE_NIGHT_NOW exits 3 before any command', `exit ${r2.status} ${r2.calls.length} calls`);
    const r2l = await tick(baseWorld([4477]), {}, [], { keepNow: true });
    ok(r2l.status === 0 && r2l.writes.length === 0 && r2l.calls.length > 0, 'round 2, finding 2: a local read-only run may still pin UPGRADE_NIGHT_NOW');
  });

  // pause, write failure, a failed read of GitHub, no --write-state
  await part(4, 'pause, failed writes, a local run', async () => {
    const w = baseWorld([4477]); w.k8s.configmaps.items.push({ metadata: { name: 'upgrade-lane-state' }, data: { pause: 'tom 2026-11-10' } });
    const r = await tick(w);
    ok(r.status === 0 && /PAUSED/.test(r.stderr) && !r.stderr.includes('tom 2026-11-10') &&
      !JSON.stringify(r.summary).includes('tom 2026-11-10') && r.writes.length === 1 && r.summary.owed_work.paused &&
      r.summary.owed_work.outstanding?.length === 0 && !r.calls.some(c => c.cmd === 'gh'), 'OP754: idle pause publishes a successful heartbeat and no GitHub activity', `exit ${r.status} writes ${r.writes.length} calls ${r.calls.map(c => c.cmd).join(',')}`);
    // OP1558: scripts/tests/upgrade-exporter/test_exporter.py (paused()) has a copy of this shape
    ok(r.summary.owed_work.paused === true && !['history', 'error', 'verify'].some(k => k in r.summary) && Object.keys(r.m.data).sort().join() === 'mode,records,summary,table,updated' && r.m.data.updated === r.summary.at,
      'OP1558: the idle paused state has the shape the upgrade-exporter reads as a pause: owed_work.paused, no history', JSON.stringify({ s: Object.keys(r.summary), d: Object.keys(r.m.data) }));
    w.k8s.configmaps.items.at(-1).data.pause = false;
    const malformed = await tick(w, { UPGRADE_NIGHT_MODE: 'live' });
    ok(malformed.status === 1 && malformed.writes.length === 0 && !malformed.calls.some(c => c.cmd === 'gh'), 'OP754: malformed pause control fails closed', malformed.stderr);
    const wf = baseWorld([4477]); wf.failApply = true;
    const r2 = await tick(wf);
    ok(r2.status === 2 && /ERROR upgrade-night: STATE WRITE FAILED/.test(r2.stderr), 'a failed state write exits 2 with an ERROR line', `exit ${r2.status}`);
    const wl = baseWorld([4477]); wl.failList = true;
    const r3 = await tick(wl);
    ok(r3.status === 1 && r3.writes.length === 1 && r3.m.metadata?.name === 'upgrade-lane-state' && /failed/i.test(r3.m.data?.error || ''), 'OP754: a failed GitHub read is recorded and still exits failed', `exit ${r3.status} error=${r3.m.data?.error}`);
    const wlf = baseWorld([4477]); wlf.failList = true; wlf.failApply = true;
    const r3f = await tick(wlf);
    ok(r3f.status === 1, 'a failed tick whose error record cannot be written exits 1');
    const r4 = await tick(baseWorld([4477]), {}, []);
    ok(r4.status === 0 && r4.writes.length === 0 && r4.calls.length > 0, 'without --write-state the tick makes reads only');
    // OP1544: every way a started tick ends leaves exactly one evidence line, and its state says
    // what was really written; a run refused before it starts leaves none
    const ev1 = x => (x.evidence.length === 1 ? x.evidence[0] : { count: x.evidence.length });
    ok(ev1(r).owed_work?.paused === true && ev1(r).state === 'written' && ev1(r).exit === 0 && ev1(r).github_writes === 0 &&
      JSON.stringify(ev1(r).github_writes_by_kind) === '{"records":0,"retries":0,"mirrors":0,"rollback":0}' && !r.stderr.includes('tom 2026-11-10') &&
      JSON.stringify(r.summary.github_writes_by_kind) === '{"records":0,"retries":0,"mirrors":0,"rollback":0}', 'OP1544: a paused tick logs one evidence line (paused, no writes) and never the pause text', JSON.stringify(r.evidence));
    ok(ev1(r2).state === 'failed' && ev1(r2).exit === 2, 'OP1544: a tick whose state write failed logs one line with exit 2', JSON.stringify(r2.evidence));
    ok(ev1(r3).exit === 1 && /the tick failed/.test(ev1(r3).error || '') && ev1(r3).mode === 'dryrun' && ev1(r3).state === 'error record only', 'OP1544: a tick that fails logs one line with exit 1, a short error and that only the error record was written', JSON.stringify(r3.evidence));
    ok(ev1(r3f).exit === 1 && ev1(r3f).state === 'failed', 'OP1544: a failed tick whose error record was refused says so', JSON.stringify(r3f.evidence));
    const r3l = await tick(wl, {}, []);
    ok(r3l.status === 1 && r3l.writes.length === 0 && ev1(r3l).exit === 1 && ev1(r3l).state === 'not written (local run)', 'OP1544: a failed local run says that nothing was written', JSON.stringify(r3l.evidence));
    const wlu = baseWorld([4477]); wlu.failList = true; wlu.pauseFailFromRead = 1;
    const r3u = await tick(wlu);
    ok(r3u.status === 1 && r3u.writes.length === 0 && ev1(r3u).state === 'not written', 'OP1544: a failed tick that cannot read the lane state writes no record and says so', JSON.stringify(r3u.evidence));
    ok(ev1(malformed).exit === 1 && ev1(malformed).state === 'not written' && ev1(malformed).mode === 'live' && /unreadable: data\.pause/.test(ev1(malformed).error || ''), 'OP1544: a tick that stops at an unreadable control logs one line with the reason', JSON.stringify(malformed.evidence));
    const refusedRun = await tick(baseWorld([4477]), { UPGRADE_NIGHT_MODE: 'auto' });
    ok(refusedRun.status === 3 && refusedRun.evidence.length === 0, 'OP1544: a run refused for its settings is not a tick and logs no evidence line');
    ok(ev1(r4).state === 'not written (local run)' && ev1(r4).exit === 0, 'OP1544: a local run logs one line that says nothing was written', JSON.stringify(r4.evidence));
    ok(r4.calls.every(c => L.isReadOnlyCommand(c.cmd, c.argv)), 'every call of a local run is a read');
  });

  // OP754: exercise the shipped entry point with a stateful candidate and then
  // replay a declaration and verification debt left by the previously installed lane.
  await part(4, 'a stateful candidate and older debt (OP754)', async () => {
    const pr = 4477;
    const head = fact(pr).head_sha;
    const live = { UPGRADE_NIGHT_MODE: 'live', UPGRADE_NIGHT_LIVE_CLASSES: M.LANE_A_CLASSES.join(','), GH_TOKEN_PERMISSIONS_FILE: permWrite };
    const state = data => ({ metadata: { name: 'upgrade-lane-state', resourceVersion: '8' }, data });
    const w = baseWorld([pr]);
    const b = structuredClone(w.k8s['replicationsources.volsync.backube'].items[0]);
    b.metadata = { namespace: 'media', name: 'canary-aws', labels: flux('plex-hw-canary', 'media') };
    w.k8s['replicationsources.volsync.backube'].items.push(b);
    w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items.find(x => x.metadata.name === 'plex-hw-canary')
      .status.inventory = { entries: [{ id: 'media_plex-hw-canary_apps_Deployment' }] };
    w.k8s['deployments.apps'].items.push({ metadata: { namespace: 'media', name: 'plex-hw-canary', generation: 1 },
      spec: { replicas: 1 }, status: { observedGeneration: 1, replicas: 1, updatedReplicas: 1, readyReplicas: 1, availableReplicas: 1 } });
    w.k8s.configmaps.items.push(state({}));
    const stateful = await tick(w, live);
    const act = r => r.writes.filter(c => c.argv.includes('--field-manager=upgrade-night-activity')).map(c => JSON.parse(JSON.parse(c.stdin).data.activity));
    ok(stateful.status === 0 && stateful.rec(pr).backup?.stateful && !stateful.merges.length && !act(stateful).length,
      'OP1236: a stateful class cannot declare or start an ordinary live merge', JSON.stringify(stateful.summary.pilot));

    const laneItem = History.laneItem(w.prs[pr], M.REPO, rules, PRIOR_AT);
    const doc = History.emptyDoc();
    const commit = 'f'.repeat(40);
    const carrier = { repo: M.REPO, pr, head };
    const actor = { kind: 'lane' };
    const event = (type, from, to, fields = {}) => History.makeEvent({ item_id: laneItem.id, type, from, to, at: PRIOR_AT,
      actor, recorded_by: 'lane', carrier, ...fields });
    doc.items[laneItem.id] = laneItem.desc;
    doc.events.push(event('observed', null, 'needed', { lane: 'A-night', class: 'cluster-change', reason: 'legacy stateful fixture' }),
      event('merge-attempted', 'needed', 'in_progress', { at: NOW, lane: 'A-night', attempt: 1 }),
      event('merged', 'in_progress', 'merged_unverified', { at: NOW, attempt: 1, evidence: { merge_commit: commit } }));
    const a = { schema: 'haynes.upgrade-night-activity/v1', action: 'upgrade', pr, head, original_merge: null,
      started_at: T(NOW) / 1000, until: T(NOW) / 1000 + 14400,
      scope: ['Deployment/media/plex-hw-canary', 'Kustomization/media/plex-hw-canary'] };
    const candidate = Verify.candidatesOf(doc, { practice: false }).list.find(c => c.pr === pr);
    if (a && candidate) {
      const owed = baseWorld([4662]);
      owed.historySeed = doc;
      owed.k8s.configmaps.items.push(state({ pause: 'fixture hold', activity: JSON.stringify(a) }));
      const missingControl = await tick({ ...owed, configMapsListTimeout: true, pauseFailFromRead: 1 }, live);
      ok(missingControl.status === 1 && /unreadable: data\.pause/.test(missingControl.stderr) &&
        missingControl.writes.length === 0 && !missingControl.calls.some(c => c.cmd === 'gh') &&
        Verify.candidatesOf(owed.historySeed, { practice: false }).list.some(c => c.pr === pr),
      'OP754: namespace list and named control failure stop every write despite durable verification debt and activity', missingControl.stderr);

      const malformedWorld = structuredClone(owed);
      malformedWorld.k8s.configmaps.items.at(-1).data.pause = false;
      const malformedControl = await tick(malformedWorld, { ...live, FAKE_NOW: '2026-11-02T11:00:00Z' });
      ok(malformedControl.status === 1 && malformedControl.writes.length === 0 &&
        !malformedControl.calls.some(c => c.cmd === 'gh') && !N.readActivity(JSON.stringify(a), T('2026-11-02T11:00:00Z')),
      'OP754: malformed control prevents even expiry cleanup of an existing activity', malformedControl.stderr);

      const namedControl = await tick({ ...owed, configMapsListTimeout: true }, { ...live, FAKE_NOW: '2026-11-02T07:15:00Z' });
      ok(namedControl.status === 0 && namedControl.summary.owed_work?.paused &&
        namedControl.calls.some(c => c.argv.includes('metadata.name=upgrade-lane-state')) &&
        namedControl.summary.verify?.evaluated?.includes(pr) && !namedControl.ghWrites.length && !namedControl.merges.length,
      'OP754: a readable named pause preserves paused verification when the broad list is unavailable', JSON.stringify(namedControl.summary.owed_work));

      const pending = await tick(owed, { ...live, FAKE_NOW: '2026-11-02T07:15:00Z' });
      ok(pending.status === 0 && pending.summary.owed_work?.paused && pending.summary.verify?.evaluated?.includes(pr) &&
        pending.summary.owed_work.outstanding?.some(x => x.pr === pr && x.state === 'merged_unverified') &&
        pending.summary.activity?.pr === pr && !pending.lockWrites.length && !pending.ghWrites.length && !pending.merges.length &&
        !pending.calls.some(c => c.cmd === 'gh' && c.argv[1] === 'list' && c.argv.includes('open')),
      'OP754: a paused tick evaluates the durable merge and retains its declaration while verification is owed',
      JSON.stringify({ verify: pending.summary.verify, owed: pending.summary.owed_work }).slice(0, 1300));

      const closed = structuredClone(doc);
      closed.events.push(...Verify.eventsFor(candidate, { verdict: 'verified', facts: [{ fact: 'stable', result: 'pass' }], why: 'fixture verified' },
        '2026-11-02T07:15:00Z', M.REPO));
      const complete = await tick({ ...owed, historySeed: closed }, { ...live, FAKE_NOW: '2026-11-02T07:30:00Z' });
      ok(complete.status === 0 && act(complete).length === 1 && act(complete)[0] === null &&
        complete.summary.activity === null && complete.summary.owed_work.outstanding?.length === 0,
      'OP754: durable verification clears only the declaration and paused heartbeat continues', JSON.stringify(complete.summary));
      const expired = await tick(owed, { ...live, FAKE_NOW: '2026-11-02T11:00:00Z' });
      ok(expired.status === 0 && act(expired).length === 1 && act(expired)[0] === null && expired.summary.activity === null &&
        N.readActivity(JSON.stringify(a), (a.until - 1) * 1000)?.pr === pr && N.readActivity(JSON.stringify(a), a.until * 1000) === null,
      'OP754: expiry removes an abandoned declaration even while history still owes work', JSON.stringify(expired.summary.activity));
      const cleanup = baseWorld([4477]);
      cleanup.historySeed = closed;
      cleanup.k8s.configmaps.items.push(state({ activity: JSON.stringify(a) }));
      const cleaned = await tick(cleanup, { ...live, FAKE_NOW: '2026-11-02T07:30:00Z' });
      const ledgerApply = cleaned.calls.find(c => c.argv.includes('--field-manager=upgrade-night-ledger'));
      ok(act(cleaned)[0] === null && ledgerApply && JSON.parse(ledgerApply.stdin).metadata.resourceVersion === '9',
        'OP754: successful activity CAS cleanup advances its own routine PR ledger precondition');
      const intervening = await tick({ ...cleanup, externalActivityCleanup: true }, { ...live, FAKE_NOW: '2026-11-02T07:30:00Z' });
      ok(intervening.status === 2 && intervening.ghWrites.length === 0 &&
        /activity state write failed/.test(intervening.summary.pr_records?.why_not || '') &&
        !intervening.writes.some(c => c.argv.includes('--field-manager=upgrade-night-ledger')),
      'OP754: a foreign write before activity cleanup invalidates the initial routine PR snapshot', JSON.stringify(intervening.summary.pr_records));
    } else ok(false, 'OP754: the legacy stateful merge fixture retains durable verification debt');
    const dry = await tick(w, { ...live, UPGRADE_NIGHT_MODE: 'dryrun' });
    ok(dry.status === 0 && dry.merges.length === 0 && act(dry).length === 0 && dry.summary.activity === null,
      'OP754: a stateful dry-run does not declare or merge', JSON.stringify(dry.summary.merge_step));
  });

  // ── story 551: the settle gate (facts, not clocks) and F4 through the real tick ─────
  await part(4, 'the settle gate (story 551)', async () => {
    const sx = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/settle-20261110.json'), 'utf8'));
    const settleBlk = (r, n) => (r.rec(n).gates?.blockers || []).filter(b => /^settle gate: /.test(b));
    const C1 = '7'.repeat(40);
    const unapplied = (w, files, subj = "fix(container): another actor's merge (#4800)") => {
      w.mainCompare = { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, commits: [{ sha: C1, parents: [{ sha: K8S0.sha }], commit: { committer: { date: '2026-11-02T06:58:00Z' }, author: { date: '2026-11-02T06:58:00Z' }, message: subj }, author: { login: 'renovate[bot]' }, committer: { login: 'web-flow' } }] };
      w.commitFiles = { [C1]: { sha: C1, files: files.map(filename => ({ filename })) } };
      return w;
    };
    // inside the window (02:00 New York) with every other gate passing: an unapplied change
    // to #4477's target is the one blocker; one to another app is none
    const r1 = await tick(unapplied(baseWorld([4477]), ['kubernetes/main/apps/media/plex-hw-canary/app/cronjob.yaml']));
    ok(r1.status === 0 && JSON.stringify(settleBlk(r1, 4477)) === JSON.stringify(["settle gate: F1 main has a change Flux has not applied that reaches target kubernetes/main/apps/media/plex-hw-canary, chain media/plex-hw-canary: 77777777 fix(container): another actor's merge (#4800)"]) && blk(r1, 4477) === settleBlk(r1, 4477)[0], "tick: an unapplied change to the candidate's target is its only blocker, named by commit, not by time", blk(r1, 4477));
    ok(r1.summary.would_merge_broad?.pr !== 4477 && r1.rec(4477).gates.settle?.settled === false && r1.summary.settle?.read === true && r1.summary.settle.unapplied_commits?.[0]?.sha === C1, 'tick: so it is not chosen; records[].gates.settle and summary.settle say why', JSON.stringify(r1.summary.settle).slice(0, 300));
    ok(/upgrade-night dryrun: settle gate: Flux at 99999999, 1 commit\(s\) on main not fetched yet; #4477 NOT settled \(F1 main has a change/.test(r1.stderr) && /^settle gate: #4477 NOT settled \(1 blocker\)/m.test(r1.stdout), 'tick: the log and stdout carry the settle verdict per candidate', r1.stderr.split('\n').filter(l => /settle/.test(l)).join(' | '));
    const r2 = await tick(unapplied(baseWorld([4477]), ['kubernetes/main/apps/media/sonarr/app/helmrelease.yaml']));
    ok(settleBlk(r2, 4477).length === 0 && r2.rec(4477).gates.settle?.settled === true && r2.summary.would_merge_broad?.pr === 4477, 'tick: an unapplied change to an unrelated app does not hold #4477', blk(r2, 4477));
    const r3 = await tick(unapplied(baseWorld([4477, 4670]), ['kubernetes/main/apps/network/multus/app/helmrelease.yaml'], 'feat(container): update image ghcr.io/angelnu/cni-plugins to v1.10.0 (#4760)'));
    ok([4477, 4670].every(n => settleBlk(r3, n).some(b => /^settle gate: F1 .*reaches cluster-wide multus: 77777777 feat\(container\): update image ghcr\.io\/angelnu\/cni-plugins/.test(b))), 'tick: an unapplied change to a cluster-wide part (multus) holds every immediate candidate, and names multus', JSON.stringify([settleBlk(r3, 4477), settleBlk(r3, 4670)]));
    const r0 = await tick(baseWorld([4477, 4662]));
    ok(r0.rec(4477).gates.settle?.settled === true && r0.rec(4662).gates.settle?.applicable === false && settleBlk(r0, 4662).length === 0, 'tick: settled facts pass; a delayed-effect candidate (#4662) is not judged (nothing in the cluster changes now)', JSON.stringify([r0.rec(4477).gates.settle, r0.rec(4662).gates.settle]).slice(0, 300));
    ok(!/min ago|minutes|30 min/.test(JSON.stringify(r0.summary.settle) + JSON.stringify(r1.rec(4477).gates.settle)), 'tick: no clock in what the settle gate records (ruling Q-548-04)');
    // the 2026-11-10 shepherd merges through the tick, for #4477 (a target none of them touched):
    // it waits while the multus change is unapplied and while multus rolls, then may merge
    const fxWorld = inst => {
      const w = baseWorld([4477]);
      const c = sx.compare[`${M.revisionSha(inst.flux.gitrepository.status.artifact.revision)}...${inst.main}`];
      w.mainCompare = c ?? 'FAIL';
      w.commitFiles = sx.commits;
      w.k8s['gitrepositories.source.toolkit.fluxcd.io'] = { items: [inst.flux.gitrepository] };
      const rev = inst.flux.gitrepository.status.artifact.revision;
      w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items = [...w.k8s['kustomizations.kustomize.toolkit.fluxcd.io'].items.filter(k => !inst.flux.kustomizations.some(x => x.metadata.name === k.metadata.name && x.metadata.namespace === k.metadata.namespace)), ...inst.flux.kustomizations];
      w.k8s['helmreleases.helm.toolkit.fluxcd.io'].items.push(...inst.flux.helmreleases.filter(h => h.metadata.name !== 'plex-hw-canary'));
      void rev;
      return w;
    };
    for (const inst of sx.instants.filter(i => i.id !== 'only-4767')) {
      const r = await tick(fxWorld(inst), { FAKE_NOW: inst.at });
      const sb = settleBlk(r, 4477);
      const want = inst.want.unrelated;
      ok(want === 'settled' ? sb.length === 0 && r.rec(4477).gates.settle?.settled === true : sb.length > 0 && sb.every(b => /multus/.test(b)) && !sb.some(b => /min ago/.test(b)),
        `tick at ${inst.at} (2026-11-10, ${inst.id}): #4477 ${want === 'settled' ? 'is not held' : 'waits, and the blocker names multus'}`, sb.join(' | ') || JSON.stringify(r.rec(4477).gates.settle).slice(0, 300));
    }
    // fail closed through the tick
    const wg = baseWorld([4477]); wg.k8s['gitrepositories.source.toolkit.fluxcd.io'] = 'FAIL';
    ok(settleBlk(await tick(wg), 4477).includes('settle gate: unreadable: GitRepository flux-system/haynes-ops'), 'tick: an unreadable Flux source is a settle blocker');
    const wm = baseWorld([4477]); wm.mainCompare = 'FAIL';
    ok(settleBlk(await tick(wm), 4477).some(b => /^settle gate: F1 unreadable: what main has that Flux has not fetched \(unreadable: compare 99999999\.\.\.main\)$/.test(b)), 'tick: an unreadable compare of the source with main is a settle blocker');
    const wp = baseWorld([4670]); wp.k8s['helmreleases.helm.toolkit.fluxcd.io'].items[0].status = { observedGeneration: 1, conditions: [{ type: 'Ready', status: 'Unknown', reason: 'Progressing' }] };
    ok(settleBlk(await tick(wp), 4670).some(b => /^settle gate: F2 the target is not settled: HelmRelease database\/mosquitto: Ready Unknown \(Progressing\)$/.test(b)), "tick: a HelmRelease of the target's namespace in flight holds it (F2)");
    const wq = baseWorld([4477]); wq.k8s['helmreleases.helm.toolkit.fluxcd.io'].items[0].status = { observedGeneration: 1, conditions: [{ type: 'Ready', status: 'Unknown', reason: 'Progressing' }] };
    ok(settleBlk(await tick(wq), 4477).length === 0, 'tick: the same HelmRelease in another namespace does not hold #4477 (scope, not a cluster-wide hold)');
    // live mode: the settle gate and F4 hold the merge
    const rl = await tick(unapplied(pilotWorld(), [PILOT_PATH]), PILOT_LIVE);
    ok(rl.status === 0 && rl.merges.length === 0 && rl.summary.would_merge === null && settleBlk(rl, PILOT_PR).length === 1 && rl.lockWrites.length === 0, 'live: an unapplied change to the target holds the pilot before lock take', `merges=${rl.merges.length} ${blk(rl, PILOT_PR)}`);
    const wj = pilotWorld(); wj.k8s['jobs@upgrade-agent'] = { items: [{ metadata: { name: 'upgrade-shepherd-29907120', labels: { 'app.kubernetes.io/controller': 'upgrade-shepherd' }, ownerReferences: [{ kind: 'CronJob', name: 'upgrade-shepherd' }] }, status: { active: 1 } }] };
    const rj = await tick(wj, PILOT_LIVE);
    ok(rj.merges.length === 0 && (rj.summary.merge_step?.lane_refusals || []).some(x => /^F4 a Job that can merge is running: upgrade-shepherd-29907120 \(the shepherd\)$/.test(x)) && /F4 shepherd Jobs: a Job that can merge is running/.test(rj.stderr), 'live: a running shepherd Job holds the merge (F4), logged', JSON.stringify(rj.summary.merge_step?.lane_refusals));
    const rd = await tick(wj);
    ok(rd.merges.length === 0 && rd.summary.merge_step_shepherd_jobs?.active?.length === 1, 'dry-run: F4 is recorded like the other facts (summary.merge_step_shepherd_jobs)');
    // static: one settle read per tick, judged per candidate (the dry-run shadow has its own, one per tick)
    const shadowSrc = night.slice(night.indexOf('export async function pilotShadow('), night.indexOf('export async function safePilotShadow('));
    ok(count(shadowSrc, /M\.readSettleFacts\(/g) === 1 && /settleFacts \?\?= M\.readSettleFacts\(/.test(shadowSrc) && count(night.replace(shadowSrc, ''), /M\.readSettleFacts\(/g) === 2 && count(night, /M\.settleVerdict\(/g) === 2 && /blockers\.push\(\.\.\.sv\.blockers\.map\(b => `settle gate: \$\{b\}`\)\);/.test(night), 'run-night.mjs: one shared initial settle read and a separate pilot boundary read');
  });
  // ── 6. story 549 through the tick: one record per PR, one retry per head ─────────
  await part(4, 'one record per PR, one retry per head (story 549)', async () => {
    const permW = join(tmp, 'perm-549.json'); writeFileSync(permW, '{"contents":"write","pull_requests":"write","checks":"read"}');
    const permR = join(tmp, 'perm-549-read.json'); writeFileSync(permR, '{"contents":"write","pull_requests":"read","checks":"read"}');
    const W = { GH_TOKEN_PERMISSIONS_FILE: permW };
    const BOX = '\n\n---\n\n - [ ] <!-- rebase-check -->If you want to rebase/retry this PR, check this box\n';
    const cfg549 = M.recordConfig(rules);
    const failWorld = (nums, failing) => {
      const w = baseWorld(nums);
      for (const n of failing) { const p = w.prs[n]; p.body += BOX; p.statusCheckRollup = p.statusCheckRollup.map(c => (c.name === 'Flux Local - Success' ? { ...c, conclusion: 'FAILURE' } : c)); }
      return w;
    };
    const gh = () => JSON.parse(readFileSync(ghFile, 'utf8'));
    const ledgerNow = () => (existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : null);
    const own = n => (gh().comments[n] || []).filter(c => c.user.login === 'haynes-ops-bot[bot]' && c.body.startsWith(cfg549.marker));
    const mirrors = (r, n) => { const c = own(n); const pub = c.length === 1 ? M.parseRecord(c[0].body, cfg549) : null; return !!pub && M.recordContentKey(pub) === M.recordContentKey(M.projectRecord(r.rec(n), cfg549)); };
    const pullWrites = (r, n) => r.ghWrites.filter(c => c.argv[3] === `repos/thaynes43/haynes-ops/pulls/${n}`);

    // the steady state: a first tick writes one record per PR, an identical tick writes none
    const calm = baseWorld([4477, 4708]);
    const c1 = await tick(calm, W);
    ok(c1.status === 0 && c1.ghWrites.length === 2 && c1.summary.github_writes === 2 && c1.summary.pr_records?.created?.join() === '4477,4708' && c1.ghWrites.every(isPrWrite), 'records: the first tick creates one record per open Renovate PR (2 writes)', JSON.stringify(c1.summary.pr_records));
    ok(mirrors(c1, 4477) && mirrors(c1, 4708), 'records: each comment carries the record the tick wrote to upgrade-lane-state');
    ok(/upgrade-night dryrun: PR records: 2 written \(created #4477, #4708; updated none; demoted none\), 0 current/.test(c1.stderr) && /upgrade-night dryrun: GitHub writes this tick: 2 \(no merge in dry-run; records 2, retries 0, mirrors 0, rollback 0\)/.test(c1.stderr), 'records: the log line counts the writes, by kind (OP1544)', c1.stderr.split('\n').filter(l => /PR records|GitHub writes/.test(l)).join(' | '));
    ok(c1.evidence.length === 1 && c1.evidence[0].github_writes === 2 && c1.evidence[0].github_writes_by_kind?.records === 2 && c1.evidence[0].github_writes_by_kind.retries === 0 &&
      JSON.stringify(c1.summary.github_writes_by_kind) === '{"records":2,"retries":0,"mirrors":0,"rollback":0}' && c1.evidence[0].state === 'written' &&
      !/127\.0\.0\.1|https?:|ghs_/.test(JSON.stringify(c1.evidence)), 'OP1544: the tick logs one evidence line; its two writes are records, and the line names no address', JSON.stringify(c1.evidence));
    const c2 = await tick(calm, W, ['--write-state'], { keepGh: true });
    ok(c2.ghWrites.length === 0 && c2.summary.github_writes === 0 && c2.summary.pr_records?.current?.join() === '4477,4708' && own(4477).length === 1, 'records: the next identical tick makes no GitHub write (steady state 0), and still one record per PR', JSON.stringify(c2.summary.pr_records));
    ok(mirrors(c2, 4477) && mirrors(c2, 4708), 'records: the unchanged comments still match the state, apart from the time');
    // story 593 (M5): the first tick also wrote the history and its marker, and the PR-write
    // phase still wrote (the marker is its own ConfigMap, not a write to upgrade-lane-state)
    ok(c1.writes.some(w => w.argv[2] === '--field-manager=upgrade-night-history-marker') && c1.summary.history?.marker === 'written' && c1.summary.pr_records?.created?.join() === '4477,4708' && c1.summary.pr_records.why_not === null,
      'story 593 (M5): a tick that writes the history marker still writes the PR records', JSON.stringify({ marker: c1.summary.history?.marker, created: c1.summary.pr_records?.created, why: c1.summary.pr_records?.why_not }));
    // story 593 (L2, L3): #4477 left the open list, merged by Renovate: after the open records
    // (#4708, current), one edit carries terminal on #4477's record, and the history marks it
    const gone = baseWorld([4708]);
    const g7 = toGh(fact(4477));
    gone.mergedList = [{ number: 4477, title: g7.title, author: { login: 'app/renovate' }, mergedAt: '2026-11-02T06:58:00Z', mergedBy: { login: 'app/renovate' }, labels: g7.labels, body: g7.body, files: g7.files, mergeCommit: { oid: 'c'.repeat(40) }, headRefOid: fact(4477).head_sha }];
    const c3 = await tick(gone, W, ['--write-state'], { keepGh: true });
    const rec4477 = own(4477).length === 1 ? M.parseRecord(own(4477)[0].body, cfg549) : null;
    const hist = () => JSON.parse(readFileSync(historyFile, 'utf8'));
    const mergedEv = hist().data.events.trim().split('\n').map(JSON.parse).find(e => e.type === 'merged' && e.carrier?.pr === 4477);
    ok(c3.ghWrites.length === 1 && /issues\/comments\/\d+$/.test(c3.ghWrites[0].argv[3]) && rec4477?.terminal?.type === 'merged' && rec4477.terminal.merge_commit === 'c'.repeat(40) && c3.summary.pr_records?.current?.join() === '4708' && c3.summary.history?.mirrors?.updated?.join() === '4477',
      'story 593 (L2, L3): after the open records, one edit puts terminal (merged) on #4477\'s record', JSON.stringify({ writes: c3.ghWrites.map(w => w.argv[3]), mirrors: c3.summary.history?.mirrors, terminal: rec4477?.terminal }));
    ok(Object.values(JSON.parse(hist().data.items)).some(d => d.mirrored && d.pr === 4477) && c3.summary.history.mirrors.marked?.written === true, 'story 593 (L2): the history marks the terminal mirrored', JSON.stringify(c3.summary.history.mirrors.marked));
    ok(JSON.stringify(c3.summary.github_writes_by_kind) === '{"records":0,"retries":0,"mirrors":1,"rollback":0}' && c3.summary.github_writes === 1 &&
      /upgrade-night dryrun: terminal mirrors: 1 GitHub write\(s\); updated #4477; current 0/.test(c3.stderr) && c3.evidence[0]?.github_writes_by_kind?.mirrors === 1,
    'OP1544: the terminal mirror edit is counted as a mirror and has its own log line', `${JSON.stringify(c3.summary.github_writes_by_kind)} ${c3.stderr.split('\n').filter(l => /terminal mirrors/.test(l)).join(' | ')}`);
    const c4 = await tick(gone, W, ['--write-state'], { keepGh: true });
    ok(c4.ghWrites.length === 0 && !c4.summary.history?.mirrors, 'story 593 (L2): the next tick owes nothing and reads no comment for it', JSON.stringify(c4.summary.history?.mirrors));
    // L3: a denial on a terminal mirror halts only the mirrors; the open records are not halted
    const gone2 = baseWorld([4708]);
    gone2.mergedList = [{ ...gone.mergedList[0], number: 4708, title: toGh(fact(4708)).title, body: toGh(fact(4708)).body, labels: toGh(fact(4708)).labels, files: toGh(fact(4708)).files }];
    gone2.list = gone2.list.filter(x => x.number !== 4708);
    const c5 = await tick({ ...gone2, ghWriteFail: true }, W, ['--write-state'], { keepGh: true });
    ok(c5.summary.history?.mirrors?.halt && /a denial is a stop/.test(c5.summary.history.mirrors.halt.why) && /until a person removes meta\.mirror_halt in ConfigMap upgrade-ledger/.test(c5.summary.history.mirrors.halt.why) && !ledgerNow()?.halt && /ERROR upgrade-night dryrun: TERMINAL MIRRORS HALTED/.test(c5.stderr) && JSON.parse(hist().data.meta).mirror_halt,
      'story 593 (L3): a denied terminal edit halts the mirrors (meta.mirror_halt), not the open-PR records (no retry_ledger.halt)', JSON.stringify({ mirrors: c5.summary.history?.mirrors, ledgerHalt: ledgerNow()?.halt }));
    const c6 = await tick(baseWorld([4477]), W, ['--write-state'], { keepGh: true });
    ok(c6.summary.pr_records?.why_not === null && /halted/.test(c6.summary.history?.mirrors?.why_not || ''), 'story 593 (L3): on the next tick the open-PR records still write; the mirrors wait for a person', JSON.stringify({ pr: c6.summary.pr_records?.why_not, mirrors: c6.summary.history?.mirrors }));

    // two stalled PRs: the per-tick cap ticks one; the record shows it; the ledger first
    const fw = failWorld([4477, 4670, 4708], [4477, 4670]);
    const t1 = await tick(fw, W);
    ok(t1.rec(4477).lane === 'BLOCKED' && t1.rec(4477).class === 'check-failing' && t1.rec(4670).class === 'check-failing', 'retry: the stalled PRs read BLOCKED check-failing', `${t1.rec(4477).class} ${t1.rec(4670).class}`);
    ok(JSON.stringify(t1.summary.retry?.eligible) === '[4477,4670]' && JSON.stringify(t1.summary.retry?.tried) === '[4477]' && t1.summary.retry.attempts[0]?.outcome === 'ticked', 'retry: two eligible, the per-tick cap (1 box write) ticks #4477', JSON.stringify(t1.summary.retry));
    ok(t1.rec(4477).retry?.state === 'ticked' && t1.rec(4670).retry?.state === 'deferred' && /per-tick cap \(1 box write\) is used this tick/.test(t1.rec(4670).retry.why), 'retry: the records say ticked and deferred');
    const pw = pullWrites(t1, 4477);
    ok(pw.length === 1 && pullWrites(t1, 4670).length === 0 && JSON.parse(pw[0].stdin).body === M.tickRetryBox(fw.prs[4477].body).body, 'retry: one PR body edit, the box ticked and nothing else changed');
    const ledgerApplies = t1.calls.filter(c => c.cmd === 'kubectl' && c.argv.includes('--field-manager=upgrade-night-ledger'));
    const ledOf = c => JSON.parse(JSON.parse(c.stdin).data.retry_ledger);
    const iIntent = t1.calls.findIndex(c => c.cmd === 'kubectl' && c.argv.includes('--field-manager=upgrade-night-ledger') && ledOf(c).retries?.[4477]?.[0]?.status === 'intent');
    ok(iIntent >= 0 && iIntent < t1.calls.indexOf(pw[0]), 'retry: the ledger entry (intent) is written before the box is ticked');
    // F6/F8: before any GitHub write the ledger is proved writable, at the version the tick read
    const iFirstGh = t1.calls.findIndex(c => c.cmd === 'gh' && c.argv[1] === '--method');
    ok(t1.calls.indexOf(ledgerApplies[0]) < iFirstGh && JSON.parse(ledgerApplies[0].stdin).metadata.resourceVersion === undefined && ledgerApplies.slice(1).every(c => /^\d+$/.test(JSON.parse(c.stdin).metadata.resourceVersion || '')), 'retry (F6/F8): the ledger is written before any GitHub write, and every later ledger write carries the version it last saw', JSON.stringify(ledgerApplies.map(c => JSON.parse(c.stdin).metadata.resourceVersion)));
    ok(ledgerNow()?.retries?.[4477]?.[0]?.status === 'ticked' && ledgerNow().retries[4477][0].head === fact(4477).head_sha, 'retry: the ledger ends with the tick on that head (data.retry_ledger, its own field manager)');
    ok(t1.ghWrites.length === 4 && t1.summary.github_writes === 4 && t1.ghWrites.every(isPrWrite) && t1.merges.length === 0, 'first night: 3 records and 1 retry, 4 GitHub writes, no merge', JSON.stringify(t1.ghWrites.map(c => c.argv.slice(2, 4))));
    const boxWrites = t1.ghWrites.filter(c => /\/pulls\/\d+$/.test(c.argv[3])).length;
    ok(JSON.stringify(t1.summary.github_writes_by_kind) === '{"records":3,"retries":1,"mirrors":0,"rollback":0}' && boxWrites === 1 &&
      t1.evidence[0]?.github_writes_by_kind?.retries === 1, 'OP1544: by kind, the first night is 3 record writes and 1 retry-box write, as the calls show', JSON.stringify(t1.summary.github_writes_by_kind));
    ok(own(4477).length === 1 && M.parseRecord(own(4477)[0].body, cfg549).retry.state === 'ticked' && M.parseRecord(own(4477)[0].body, cfg549).retry.history[0]?.status === 'ticked', 'retry: the retry count shows in the PR record');
    const t2 = await tick(fw, W, ['--write-state'], { keepGh: true });
    ok(t2.rec(4477).retry?.state === 'waiting-for-renovate' && pullWrites(t2, 4477).length === 0 && pullWrites(t2, 4670).length === 1 && t2.rec(4670).retry?.state === 'ticked', 'retry: next tick, #4477 waits for Renovate (no second tick on its head) and #4670 gets the cap', JSON.stringify(t2.summary.retry?.attempts));
    ok(t2.summary.pr_records?.updated?.join() === '4477,4670' && t2.summary.pr_records.current.join() === '4708' && t2.ghWrites.length === 3, 'retry: the two changed records are edited in place; the third is current', JSON.stringify(t2.summary.pr_records));
    // Renovate acted: a new head on #4477, and the check fails again
    const g = gh(); delete g.pulls[4477]; writeFileSync(ghFile, JSON.stringify(g));
    const fw3 = structuredClone(fw); const NEWH = 'b'.repeat(40);
    fw3.prs[4477].headRefOid = NEWH; fw3.prs[4477].commits = fw3.prs[4477].commits.map((c, i, a) => (i === a.length - 1 ? { ...c, oid: NEWH } : c));
    const t3 = await tick(fw3, W, ['--write-state'], { keepGh: true });
    ok(t3.rec(4477).lane === 'BLOCKED' && t3.rec(4477).class === 'check-failing-after-retry' && /^failed again on bbbbbbbb after one retry on [0-9a-f]{8} at /.test(t3.rec(4477).reason) && t3.rec(4477).retry?.state === 'failed-again', 'retry: a second failure on the new head blocks the PR with its reason', `${t3.rec(4477).class}: ${t3.rec(4477).reason}`);
    ok(pullWrites(t3, 4477).length === 0 && ledgerNow().retries[4477][0].outcome === 'failed-again' && ledgerNow().retries[4477][0].next_head === NEWH, 'retry: no retry on the new head; the ledger records the outcome');
    ok(M.parseRecord(own(4477)[0].body, cfg549).class === 'check-failing-after-retry' && own(4477).length === 1, 'retry: the record on the PR shows the block');
    const t4 = await tick(fw3, W, ['--write-state'], { keepGh: true });
    ok(t4.rec(4477).class === 'check-failing-after-retry' && pullWrites(t4, 4477).length === 0, 'retry: it stays blocked on later ticks');
    // resolved: the head after a retry passes
    const okw = baseWorld([4477]); okw.ledger = JSON.stringify({ schema: M.LEDGER_SCHEMA, retries: { 4477: [{ head: 'c'.repeat(40), at: '2026-11-02T06:30:00.000Z', status: 'ticked', checks: ['x'] }] }, halt: null });
    const t5 = await tick(okw, W);
    ok(t5.rec(4477).retry?.state === 'resolved' && ledgerNow()?.retries?.[4477]?.[0]?.outcome === 'resolved' && t5.rec(4477).lane === 'LANE-A', 'retry: the head after a retry passed: resolved, recorded in the ledger', JSON.stringify(t5.rec(4477).retry));
    // a refused write: reported with its reason, stops the rest, the state still lands
    const t6 = await tick({ ...failWorld([4477, 4708], [4477]), ghWriteFail: true }, W);
    ok(t6.status === 0 && t6.summary.retry.attempts[0]?.outcome === 'write-failed' && /HTTP 403|Resource not accessible/.test(t6.summary.retry.attempts[0].why) && JSON.stringify(t6.summary.pr_records?.not_attempted) === '[4477,4708]' && !(t6.summary.pr_records.current || []).length, 'refused write: the retry write is reported with its reason, the records are not attempted, none is called current', JSON.stringify({ r: t6.summary.retry.attempts, p: t6.summary.pr_records }));
    ok(t6.ghWrites.length === 1 && ledgerNow()?.retries?.[4477]?.[0]?.status === 'write-failed' && t6.m.data?.summary, 'refused write: one write tried, counted in the ledger, the tick state written');
    ok(/a denial is a stop/.test(ledgerNow()?.halt?.why || '') && /retry write on #4477 failed: gh api --method PATCH repos\/thaynes43\/haynes-ops\/pulls\/4477: gh: Resource not accessible by integration \(HTTP 403\)/.test(t6.stderr) && !JSON.stringify(t6.summary).includes('Resource not accessible'), 'refused write (F3/F4): a 403 halts in the ledger; the raw line is in the Job log, not in the state', JSON.stringify(ledgerNow()?.halt));
    const t6b = await tick(failWorld([4477, 4708], [4477]), W, ['--write-state'], { keepGh: true });
    ok(t6b.ghWrites.length === 0 && /^halted: the retry box write on #4477 was refused by GitHub \(HTTP 403\)/.test(t6b.summary.pr_records?.why_not || ''), 'refused write (F4): the next tick makes no GitHub write (a denial is a stop)', t6b.summary.pr_records?.why_not);
    const t6c = await tick({ ...baseWorld([4477, 4708]), ghWriteFail: true, ghWriteFailLine: 'gh: Bad Gateway (HTTP 502)' }, W);
    ok(t6c.ghWrites.length === 1 && !ledgerNow()?.halt && /GitHub server error \(HTTP 502\)/.test(t6c.summary.pr_records?.failed?.[0]?.why || ''), 'refused write (F4): a 5xx stops this tick only, no halt', JSON.stringify(t6c.summary.pr_records?.failed));
    const t7 = await tick({ ...baseWorld([4477, 4708]), ghWriteFail: true }, W);
    ok(t7.summary.pr_records?.failed?.[0]?.pr === 4477 && /refused by GitHub \(HTTP 403\)/.test(t7.summary.pr_records.failed[0].why) && JSON.stringify(t7.summary.pr_records.not_attempted) === '[4708]' && t7.ghWrites.length === 1 && /FAILED #4477/.test(t7.stderr) && /record write failed: #4477 .*Resource not accessible by integration/.test(t7.stderr), 'refused write: a record write refused by GitHub is reported with a fixed reason (the raw line in the log), and no other write follows', JSON.stringify(t7.summary.pr_records));
    // the body changed between the read and the write; the head moved between them
    const t8 = await tick({ ...failWorld([4477], [4477]), bodyChangesAfterRead: true }, W);
    ok(pullWrites(t8, 4477).length === 0 && t8.summary.retry.attempts[0]?.outcome === 'not-written' && /PR body changed between the read and the write/.test(t8.summary.retry.attempts[0].why) && ledgerNow()?.retries?.[4477]?.[0]?.status === 'abandoned', 'retry: the body changed between the read and the write: not written this tick, nothing counted', JSON.stringify(t8.summary.retry.attempts));
    ok(t8.summary.pr_records?.created?.join() === '4477', 'retry: an abandoned retry does not stop the records');
    const t9 = await tick({ ...failWorld([4477], [4477]), headAfterRead: 'd'.repeat(40) }, W);
    ok(pullWrites(t9, 4477).length === 0 && /head moved between the read and the write/.test(t9.summary.retry.attempts[0]?.why), 'retry: the head moved between the read and the write: not written');
    // a forged record by another author: ignored and never edited
    const fwf = baseWorld([4477]);
    const forged = M.renderRecord(M.projectRecord({ schema: 'haynes.upgrade-lane/v1', pr: 4477, lane: 'LANE-A', class: 'no-cluster-effect', reason: 'forged' }, cfg549), cfg549);
    fwf.comments = { 4477: [{ id: 5, user: { login: 'haynes-ops-bot', type: 'User' }, body: forged }] };
    const t10 = await tick(fwf, W);
    ok(gh().comments[4477].find(c => c.id === 5).body === forged && !t10.ghWrites.some(c => c.argv[3].endsWith('/comments/5')) && own(4477).length === 1 && t10.summary.pr_records?.foreign_ignored?.[0]?.pr === 4477, 'records: a forged record by another author is ignored, not edited; the lane writes its own', JSON.stringify(t10.summary.pr_records));
    // no write without the token's pull_requests:write, a local run, a halt, a pause before the phase
    const t11 = await tick(failWorld([4477], [4477]), { GH_TOKEN_PERMISSIONS_FILE: permR });
    ok(t11.ghWrites.length === 0 && /the token cannot write pull requests/.test(t11.summary.pr_records?.why_not) && t11.summary.retry.attempts[0]?.outcome === 'planned', 'no PR write with a token that cannot write pull requests', JSON.stringify(t11.summary.pr_records?.why_not));
    const t12 = await tick(failWorld([4477], [4477]), W, []);
    ok(t12.ghWrites.length === 0 && t12.writes.length === 0 && t12.summary && /would create #4477/.test(t12.stderr) && /#4477 [0-9a-f]{8} WOULD-TICK/.test(t12.stderr), 'a local run (no --write-state) writes nothing and says what it would write and retry (after reading the facts at the write)', t12.stderr.split('\n').filter(l => /PR records|retry:/.test(l)).join(' | '));
    const hw = failWorld([4477], [4477]); hw.ledger = JSON.stringify({ schema: M.LEDGER_SCHEMA, retries: {}, halt: { at: '2026-11-01T00:00:00Z', why: 'test halt' } });
    const t13 = await tick(hw, W);
    ok(t13.ghWrites.length === 0 && /^halted: test halt/.test(t13.summary.pr_records?.why_not), 'a halt in the ledger stops every PR write');
    const t14 = await tick({ ...failWorld([4477], [4477]), pauseFromRead: 2, pauseFromReadValue: 'tom: hold' }, W);
    ok(t14.ghWrites.length === 0 && /paused before the PR writes/.test(t14.summary.pr_records?.why_not || ''), 'a pause set during the tick stops the PR writes and the retry', JSON.stringify(t14.summary.pr_records?.why_not));
    const lateRetry = await tick({ ...failWorld([4477], [4477]), pauseAfterRetryRecheck: true }, W);
    ok(lateRetry.ghWrites.length === 0 && /paused .*at the retry write/.test(lateRetry.summary.retry?.attempts?.[0]?.why || '') &&
      /paused just before a record write/.test(lateRetry.summary.pr_records?.stopped_by || ''),
    'OP754: pause during the final retry PR read prevents both the retry PATCH and the record POST', JSON.stringify({ retry: lateRetry.summary.retry, records: lateRetry.summary.pr_records }).slice(0, 1300));
    // the token wrote as another identity: halt after one comment, and the next tick writes nothing
    const t15 = await tick({ ...baseWorld([4477, 4708]), botLogin: 'haynes-dev-bot[bot]' }, W);
    ok(t15.ghWrites.length === 1 && /written as haynes-dev-bot\[bot\]/.test(t15.summary.pr_records?.halt?.why) && /written as haynes-dev-bot/.test(ledgerNow()?.halt?.why || ''), 'identity mismatch: one comment, then a durable halt in the ledger', JSON.stringify(t15.summary.pr_records?.halt));
    const t16 = await tick({ ...baseWorld([4477, 4708]), botLogin: 'haynes-dev-bot[bot]' }, W, ['--write-state'], { keepGh: true });
    ok(t16.ghWrites.length === 0 && /^halted:/.test(t16.summary.pr_records?.why_not), 'identity mismatch: the next tick writes nothing (no comment per tick)');
    // F1: a PR the facts at the write refuse (a non-required check stuck QUEUED) hands the slot on
    const stuck = failWorld([4477, 4670, 4708], [4477, 4670]);
    stuck.prs[4477].statusCheckRollup.push({ __typename: 'CheckRun', workflowName: 'Other', name: 'lint', status: 'QUEUED', conclusion: null, startedAt: null, completedAt: null });
    const f1 = await tick(stuck, W);
    ok(JSON.stringify(f1.summary.retry?.tried) === '[4477,4670]' && f1.summary.retry.attempts[0]?.outcome === 'not-written' && /queued or running on the head: Other \/ lint/.test(f1.summary.retry.attempts[0].why) && f1.summary.retry.attempts[1]?.outcome === 'ticked' && pullWrites(f1, 4477).length === 0 && pullWrites(f1, 4670).length === 1, 'retry (F1): the stuck PR first is refused at the write, and the next eligible PR gets the tick', JSON.stringify(f1.summary.retry?.attempts));
    ok(f1.rec(4477).retry?.state === 'not-written' && !(ledgerNow()?.retries?.[4477]) && f1.summary.github_writes === 4, 'retry (F1): the refused PR leaves no ledger entry; 3 records and 1 box this tick');
    const rulesOne = join(tmp, 'rules-one-preflight.json');
    writeFileSync(rulesOne, JSON.stringify({ ...rules, night: { ...rules.night, retry: { ...rules.night.retry, max_preflights_per_tick: 1 } } }));
    const f1b = await tick(stuck, { ...W, UPGRADE_RULES: rulesOne });
    ok(JSON.stringify(f1b.summary.retry?.tried) === '[4477]' && f1b.rec(4670).retry?.state === 'deferred' && /the 1 write-time reads allowed per tick are used/.test(f1b.rec(4670).retry.why) && f1b.ghWrites.filter(c => /pulls\/\d+$/.test(c.argv[3])).length === 0, 'retry (F1): the write-time reads are bounded per tick (max_preflights_per_tick)', JSON.stringify(f1b.summary.retry));
    // F2: a workflow run for the head not started yet (its check suite queued, no check run)
    const f2w = failWorld([4477, 4670, 4708], [4477, 4670]);
    f2w.suites = { [fact(4477).head_sha]: { total_count: 2, check_suites: [{ id: 41, app: { slug: 'github-actions' }, status: 'queued' }, { id: 42, app: { slug: 'claude' }, status: 'queued' }] } };
    const f2 = await tick(f2w, W);
    ok(/a workflow run for the head is queued \(check suite 41\)/.test(f2.summary.retry?.attempts?.[0]?.why || '') && pullWrites(f2, 4477).length === 0 && pullWrites(f2, 4670).length === 1, 'retry (F2): a workflow run queued for the head stops its retry; the next PR gets the tick', JSON.stringify(f2.summary.retry?.attempts));
    ok(f2.calls.some(c => c.cmd === 'gh' && c.argv[1] === `repos/thaynes43/haynes-ops/commits/${fact(4477).head_sha}/check-suites?per_page=100`), 'retry (F2): the check suites are read by head SHA with gh api GET (checks:read)');
    const f2u = failWorld([4477], [4477]); f2u.suites = { [fact(4477).head_sha]: 'FAIL' };
    const f2b = await tick(f2u, W);
    ok(/unreadable: the check suites of the head/.test(f2b.summary.retry?.attempts?.[0]?.why || '') && pullWrites(f2b, 4477).length === 0, 'retry (F2): unreadable check suites refuse the write');
    // F5: the pause is read again just before each record write
    const f5 = await tick({ ...baseWorld([4477, 4708]), pauseFromRead: 4, pauseFromReadValue: 'tom: hold' }, W);
    ok(f5.summary.pr_records?.created?.join() === '4477' && JSON.stringify(f5.summary.pr_records?.not_attempted) === '[4708]' && /paused just before a record write/.test(f5.summary.pr_records?.stopped_by || '') && f5.ghWrites.length === 1, 'records (F5): a pause set after the first record write stops the next one', JSON.stringify(f5.summary.pr_records));
    // F6: an intent left by a Job that ended between its ledger writes
    const intentLedger = (head, at = '2026-11-02T06:45:00.000Z') => JSON.stringify({ schema: M.LEDGER_SCHEMA, retries: { 4477: [{ head, at, status: 'intent', checks: ['x'] }] }, halt: null });
    const f6w = failWorld([4477], [4477]); f6w.ledger = intentLedger(fact(4477).head_sha);
    const f6 = await tick(f6w, W);
    ok(f6.rec(4477).retry?.state === 'ticked' && pullWrites(f6, 4477).length === 1 && ledgerNow().retries[4477][0].status === 'abandoned' && ledgerNow().retries[4477][1].status === 'ticked', 'interrupted (F6): an intent with the box unticked at the same head was not made: it is abandoned and the PR ticked now', JSON.stringify(ledgerNow()?.retries));
    const f6t = failWorld([4477], [4477]); f6t.ledger = intentLedger(fact(4477).head_sha); f6t.prs[4477].body = M.tickRetryBox(f6t.prs[4477].body).body;
    const f6b = await tick(f6t, W);
    ok(f6b.rec(4477).retry?.state === 'waiting-for-renovate' && pullWrites(f6b, 4477).length === 0 && ledgerNow().retries[4477][0].status === 'ticked', 'interrupted (F6): an intent with the box ticked was made: counted, waiting for Renovate, no second tick', JSON.stringify(f6b.rec(4477).retry));
    const f6m = structuredClone(f6w); f6m.ledger = intentLedger('e'.repeat(40));
    const f6c = await tick(f6m, W);
    ok(f6c.rec(4477).class === 'check-failing-after-retry' && pullWrites(f6c, 4477).length === 0, 'interrupted (F6): an intent followed by a new head that fails again blocks the PR', `${f6c.rec(4477).class}`);
    const f6d = await tick({ ...failWorld([4477, 4708], [4477]), failLedger: true }, W);
    ok(f6d.ghWrites.length === 0 && /the retry ledger could not be written/.test(f6d.summary.pr_records?.why_not || ''), 'interrupted (F6): a ledger that cannot be written means no GitHub write this tick', f6d.summary.pr_records?.why_not);
    // F8: an overlapping Job wrote the state after this tick read it: this tick makes no tick
    const f8w = failWorld([4477, 4708], [4477]); f8w.ledger = JSON.stringify({ schema: M.LEDGER_SCHEMA, retries: {}, halt: null }); f8w.stateRv = 12; f8w.stateRvOnRead = '11';
    const f8 = await tick(f8w, W);
    ok(f8.ghWrites.length === 0 && pullWrites(f8, 4477).length === 0 && /could not be written at the version this tick read/.test(f8.summary.pr_records?.why_not || '') && /Conflict/.test(f8.stderr), 'overlap (F8): the second writer\'s ledger write fails on the resourceVersion, so it makes no tick and no record', f8.summary.pr_records?.why_not);
    const f8ok = await tick({ ...f8w, stateRvOnRead: '12' }, W);
    ok(pullWrites(f8ok, 4477).length === 1, 'overlap (F8): the same tick at the current version ticks (the conflict test is not vacuous)');
    // the state of every record the tick wrote carries retry, which the mapping covers
    ok(t1.recs.every(r => r.retry && typeof r.retry.state === 'string'), 'every record in upgrade-lane-state carries retry');
  });
} finally {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}

if (inside) ok(false, `section "${inside}" was not awaited`);
if (!own) ok(false, `${only ? `part ${only}` : 'this run'} has no section with a check`);
console.log(`\n${only ? `part ${only} of ${PARTS}: ${own} checks of its own and ${passes + fails - own} that every part runs; ` : ''}${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
