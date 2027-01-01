#!/usr/bin/env node
// Self-test for the history of every attempt (story 593): upgrade-history.mjs and
// ConfigMaps upgrade-agent/upgrade-ledger and upgrade-ledger-marker.
//
// WHY THIS EXISTS
// ---------------
// The history is what piece 1 remembers: every attempt, and that a reverted version is
// never merged again. Every item must be keyed as the lane keys it, it must never lose an
// event to an overlapping writer, never record what it did not read, never forget a sticky
// state when it rotates, and never start over silently. This test pins, against fakes (no
// cluster, no network):
//   1. statically: one spawn site, kubectl apply --server-side of the two ConfigMaps only,
//      behind its refusals; every read through the read-only runner;
//   2. what a tick writes: first sight, a new state, lane or class (once), a close, a newer
//      version on the same PR, a merge by someone else on the item that was merged (H1),
//      nothing for an unchanged or unreadable item or an unread closer (M3);
//   3. live merge-step events and a repeated refusal collapsed;
//   4. every item by the lane's route (H2), the backfill, idempotence, reverts (L6), the
//      count comparison against GitHub's own count (M2), the split list (M1), the budget (L4);
//   5. rotation: 5,000 events under the cap, reverted kept, a lane merge kept (M4);
//   6. the writes: conflicts, failures, the marker and a lost history (M5), stuck states (L1);
//   7. terminal records: owed until mirrored (L2), never a new comment;
//   8. the readers, directly; 9. the size numbers.
//
// Usage: node scripts/upgrade-agent/lane-history-selftest.mjs
// Requires: node 24. No network, no cluster access.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillHistory } from './fixtures/full-history.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RES = join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources');
const H = await import(join(RES, 'upgrade-history.mjs'));
const RF = await import(join(RES, 'record-format.mjs'));
const R = await import(join(RES, 'night-release.mjs'));
const L = await import(join(RES, 'lane-classify.mjs'));
const M = await import(join(RES, 'night-merge.mjs'));
const rules = L.loadRules(join(RES, 'upgrade-rules.json'));
const cfg = H.historyConfig(rules);
const REPO = 'thaynes43/haynes-ops';
const AUTHORS = rules.renovate_pr_authors;
const fixture = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/upgrade-records/seq-backfill-renovate-automerge.json'), 'utf8'));
const queue = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/lane-queue-20261109.json'), 'utf8'));
const holdRules = L.parseJson5(readFileSync(join(ROOT, '.renovate/holds.json5'), 'utf8')).packageRules;

let fails = 0, passes = 0;
const ok = (cond, name, detail = '') => { if (cond) passes++; else { fails++; console.log(`FAIL ${name}${detail ? `\n     ${detail}` : ''}`); } };
const T0 = Date.parse('2026-11-13T06:00:00.000Z');
const at = (min = 0) => new Date(T0 + min * 60e3).toISOString();
const sha = c => c.repeat(40);
// Renovate's package table, as gatherFacts reads it (parsePackageTable)
const table = pkgs => '| Package | Update | Change |\n|---|---|---|\n' + pkgs.map(p => `| ${p.name} | ${p.update || ''} | \`${p.from}\` → \`${p.to}\` |`).join('\n') + '\n';
// a lane record as run-night.mjs writes it (haynes.upgrade-lane/v1), small
// the place: app<n> under kubernetes/main/apps/x (o.app moves it); the record's target and the
// merged PR's files agree, as the classifier makes them agree
const placeFiles = n => [`kubernetes/main/apps/x/app${n}/app/helmrelease.yaml`];
const rec = (pr, o = {}) => ({ schema: 'haynes.upgrade-lane/v1', pr, head: sha((pr % 10).toString(16)), fingerprint: null, package: o.pkg ?? `ghcr.io/example/app${pr}`, from: '1.0.0', to: o.to ?? '1.1.0', packages: [{ name: o.pkg ?? `ghcr.io/example/app${pr}`, update: 'minor', from: '1.0.0', to: o.to ?? '1.1.0' }],
  update_type: 'minor', lane: 'LANE-A', class: 'cluster-change', reason: `checks pass on #${pr}`, findings: [], rules: [], checks: {}, targets: [`kubernetes/main/apps/x/app${o.app ?? pr}`], files: placeFiles(o.app ?? pr), own_images: [], ...o });
// a merged PR as gh lists it, with the facts the lane's route names its item by
const mergedPr = (n, min, o = {}) => { const to = o.to ?? '1.1.0', name = o.pkg ?? `ghcr.io/example/app${n}`; const { to: _t, pkg: _p, app: _a, ...rest } = o;
  return { number: n, title: `fix(container): update image ${name} to v${to}`, author: { login: 'app/renovate' }, mergedAt: at(min), mergedBy: { login: 'app/renovate' }, labels: [{ name: 'renovate/container' }, { name: 'type/minor' }], mergeCommit: { oid: sha('a') }, headRefOid: sha('b'), body: table([{ name, update: 'minor', from: '1.0.0', to }]), files: placeFiles(o.app ?? n).map(path => ({ path })), ...rest }; };
const scanOf = (list, since = at(-30 * 1440), until = at(0), extra = {}) => ({ ok: true, list: list.filter(e => !H.isRevertTitle(e.title)), reverts: list.filter(e => H.isRevertTitle(e.title)), github_count: list.filter(e => AUTHORS.includes(e.author?.login) && !H.isRevertTitle(e.title)).length, window: { since, until }, query: 'gh pr list (test)', repo: REPO, ...extra });
const plan = (doc, o = {}) => H.planHistory({ doc, records: [], openPrs: [], verdict: null, at: at(0), repo: REPO, cfg, rules, scan: scanOf([]), backfilling: false, renovateAuthors: AUTHORS, ...o });
const withMarker = doc => ({ ...doc, meta: { ...doc.meta, backfill: { at: at(-1440), window: { since: at(-31 * 1440), until: at(-1440) }, query: 'q', events: 0, compare: null } } });
const types = p => p.events.map(e => `${e.type}:${e.from ?? 'new'}>${e.to}`);
const stateOf = (doc, id) => H.replay(doc).items.get(id)?.item.state ?? null;
const itemOf = r => RF.fromLaneRecord(r, { repo: REPO, observed_at: at(0) }).id;
const closedFate = (pr, o = {}) => ({ ...mergedPr(pr, 5), state: 'CLOSED', mergedAt: null, mergedBy: null, mergeCommit: null, closedAt: at(5), closedBy: 'renovate[bot]', closed_by_read: true, ...o });
const mergedFate = (pr, o = {}) => ({ ...mergedPr(pr, 5, o), state: 'MERGED' });

ok(cfg.ok, 'config: night.history in upgrade-rules.json is valid', cfg.why);
ok(cfg.max_bytes <= 786432 && cfg.max_bytes < 1024 * 1024, 'config: the cap is at most 768 KiB of data, under the API server\'s 1 MiB');
ok(rules.night.pr_record.fields.includes('terminal'), 'config: the PR record carries terminal (story 593 (d))');
ok(cfg.max_pr_reads_per_tick > 0 && cfg.time_budget_seconds < 600 && cfg.max_mirrors_per_tick > 0, 'config: the per-PR reads, the mirrors and the time are bounded per tick, under the Job\'s 600s deadline (L4)');

// ── 1. static ───────────────────────────────────────────────────────────────
{
  const strip = s => s.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const src = strip(readFileSync(join(RES, 'upgrade-history.mjs'), 'utf8'));
  ok((src.match(/\bspawnSync\s*\(/g) || []).length === 1, 'static: upgrade-history.mjs has exactly one spawnSync call site');
  ok(!/(?<![.\w])(execSync|execFileSync|execFile|exec|spawn|fork)\s*\(/.test(src.replace(/spawnSync\s*\(/g, '')) && /import \{ spawnSync \} from 'node:child_process'/.test(src), 'static: no other process API');
  const fn = src.slice(src.indexOf('export function applyHistory('), src.indexOf('\n}\n', src.indexOf('export function applyHistory(')));
  ok(fn.indexOf('throw new Error') < fn.indexOf('spawnSync(') && /spawnSync\('kubectl', \['apply', '--server-side', `--field-manager=\$\{manager\}`, '--force-conflicts', '-o', 'json', '-f', '-'\]/.test(fn), 'static: the spawn is a server-side apply, after its refusals');
  ok(/const HISTORY = Object\.freeze\(\{ name: 'upgrade-ledger', namespace: 'upgrade-agent' \}\)/.test(src) && /const MARKER = Object\.freeze\(\{ name: 'upgrade-ledger-marker', namespace: 'upgrade-agent' \}\)/.test(src), 'static: the two object names are constants');
  ok(!/['"](gh|git|flux|curl|helm)['"]\s*,\s*\[[^\]]*['"](merge|comment|edit|close|POST|PATCH|PUT|DELETE)['"]/.test(src) && !/ghWrite|callMerge|writePrRecords/.test(src) && /tryRun\(run, 'gh'/.test(src), 'static: GitHub is only read, through the runner; nothing here writes to GitHub or merges');
  ok((src.match(/\bfetch\s*\(/g) || []).length === 0, 'static: no fetch');
  const night = strip(readFileSync(join(RES, 'run-night.mjs'), 'utf8'));
  ok(!/import \* as H from/.test(night) && /try \{\s*H = await import\('\.\/upgrade-history\.mjs'\);/.test(night)
    && /try \{\s*hist = H\.historyPhase\(/.test(night), 'static (L5): the history read and write are separately guarded; an unreadable history holds live selection');
  ok(night.indexOf('H.historyPhase(') > night.indexOf('M.laneMergeStep(') && night.indexOf('H.historyPhase(') < night.indexOf('M.writePrRecords(') && night.lastIndexOf('M.writePrRecords(') > night.indexOf('summary.pr_records = '), 'static (L3): the history runs after the merge step; the terminal mirrors are written after the open-PR records');
  const bad = [[{ ...H.historyManifest(H.emptyDoc(), '5'), metadata: { name: 'upgrade-lane-state', namespace: 'upgrade-agent', resourceVersion: '5' } }, H.MANAGER, 'another ConfigMap'],
    [H.historyManifest(H.emptyDoc(), null), H.MANAGER, 'data without a resourceVersion'], [H.historyManifest(H.emptyDoc(), '5'), 'upgrade-night', 'the tick\'s field manager'],
    [{ ...H.initManifest(), data: { events: '' } }, H.INIT_MANAGER, 'data under the init manager'], [{ ...H.historyManifest(H.emptyDoc(), '5'), data: { events: '' } }, H.MANAGER, 'a partial data write'],
    [H.markerManifest({ schema: H.MARKER_SCHEMA, created_at: at(0) }), H.MANAGER, 'the marker under the history manager'], [{ ...H.markerManifest({}), metadata: { ...H.MARKER, resourceVersion: '1' } }, H.MARKER_MANAGER, 'a marker at a version'],
    [{ ...H.historyManifest(H.emptyDoc(), '5'), metadata: { ...H.MARKER, resourceVersion: '5' } }, H.MANAGER, 'history data on the marker']];
  for (const [m, mgr, what] of bad) { let threw = false; try { H.applyHistory(m, mgr, {}); } catch { threw = true; } ok(threw, `static: applyHistory refuses ${what} before any spawn`); }
}

// ── 2. what a tick writes ───────────────────────────────────────────────────────
const a = rec(101), b = rec(102, { lane: 'LANE-B-AGENT', class: 'rule-agent' }), c = rec(103, { lane: 'BLOCKED', class: 'check-failing' });
const p1 = plan(withMarker(H.emptyDoc()), { records: [a, b, c], openPrs: [101, 102, 103] });
{
  ok(p1.ok && JSON.stringify(types(p1)) === JSON.stringify(['observed:new>needed', 'observed:new>needed', 'observed:new>blocked']), 'tick: first sight of three open PRs is one observed event each', JSON.stringify(types(p1)));
  ok(p1.events.every(e => RF.checkEvent(e).length === 0 && e.recorded_by === 'lane' && e.actor.kind === 'lane'), 'tick: every event passes the format (checkEvent)');
  ok(plan(p1.doc, { records: [a, b, c], openPrs: [101, 102, 103], at: at(15) }).changed === false, 'tick: the same items read again write nothing');
  ok(plan(p1.doc, { records: [a, b, c], openPrs: [101, 102, 103] }).events.length === 0, 'tick: the same tick run twice writes nothing the second time');
  ok(plan(p1.doc, { records: [rec(101, { head: sha('e'), reason: 'new head' }), b, c], openPrs: [101, 102, 103], at: at(15) }).events.length === 0, 'tick: a rebase is the same item and writes nothing');
  ok(JSON.stringify(types(plan(p1.doc, { records: [a, b, rec(103)], openPrs: [101, 102, 103], at: at(15) }))) === JSON.stringify(['observed:blocked>needed']), 'tick: blocked to needed is one observed event');
  ok(JSON.stringify(types(plan(p1.doc, { records: [rec(101, { class: 'immediate-cluster-change' }), b, c], openPrs: [101, 102, 103], at: at(15) }))) === JSON.stringify(['observed:needed>needed']), 'tick: a new class in the same state is one observed event (state, lane or class)');
  const held = rec(102, { lane: 'LANE-B-OWNER', class: 'hold', findings: ['LANE-B-OWNER/hold: .renovate/holds.json5'] });
  ok(JSON.stringify(types(plan(p1.doc, { records: [a, held, c], openPrs: [101, 102, 103], at: at(15) }))) === JSON.stringify(['observed:needed>held']), 'tick: a hold is needed to held');
  const p5 = plan(p1.doc, { records: [rec(101, { to: '1.2.0' }), b, c], openPrs: [101, 102, 103], at: at(15) });
  ok(JSON.stringify(types(p5)) === JSON.stringify(['closed:needed>closed', 'observed:new>needed']) && p5.events[0].actor.kind === 'renovate' && p5.terminals.length === 0, 'tick: a newer version seen open on the same PR closes the old item and observes the new one; no terminal for an open PR');
  // the PR left the open list: merged by Renovate, on the item the lane saw
  const p6 = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), scan: scanOf([mergedPr(101, 10)]) });
  ok(JSON.stringify(types(p6)) === JSON.stringify(['merged:needed>merged_unverified']) && p6.events[0].item_id === itemOf(a) && p6.events[0].actor.login === 'renovate[bot]' && p6.events[0].recorded_by === 'lane' && p6.events[0].evidence.merge_commit === sha('a'),
    'tick: a PR that left the open list and is in the merged list: merged by Renovate, on the item the lane saw', JSON.stringify(p6.events));
  ok(p6.terminals.length === 1 && p6.terminals[0].pr === 101 && p6.terminals[0].terminal.type === 'merged', 'tick: the merge is owed to PR 101\'s record');
  ok(plan(p6.doc, { records: [b, c], openPrs: [102, 103], at: at(30), scan: scanOf([mergedPr(101, 10)]) }).events.length === 0, 'tick: the merge is recorded once');
  // H1: Renovate moved the PR to a newer version, and then it merged (or closed)
  const h1 = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), scan: scanOf([mergedPr(101, 10, { to: '1.3.0' })]) });
  const newer = H.laneItem(mergedPr(101, 10, { to: '1.3.0' }), REPO, rules, at(15)).id;
  ok(JSON.stringify(types(h1)) === JSON.stringify(['closed:needed>closed', 'merged:new>merged_unverified']) && h1.events[0].item_id === itemOf(a) && h1.events[0].actor.kind === 'renovate' && /moved to ghcr\.io\/example\/app101 1\.3\.0 before it merged/.test(h1.events[0].reason) && h1.events[1].item_id === newer && h1.events[1].recorded_by === 'lane',
    'H1: a PR moved to a newer version and then merged: the old item closes (Renovate replaced it) and the merge goes on the item that was merged', JSON.stringify(types(h1)));
  ok(h1.terminals.length === 1 && h1.terminals[0].terminal.type === 'merged' && h1.terminals[0].terminal.item === newer && h1.doc.items[newer]?.to === '1.3.0', 'H1: the PR\'s terminal names the merged item, and its description says 1.3.0', JSON.stringify(h1.terminals));
  ok(plan(h1.doc, { records: [b, c], openPrs: [102, 103], at: at(30), scan: scanOf([mergedPr(101, 10, { to: '1.3.0' })]) }).events.length === 0, 'H1: and nothing again on the next tick');
  const h1c = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, closedFate(101, { body: table([{ name: 'ghcr.io/example/app101', update: 'minor', from: '1.0.0', to: '1.3.0' }]) })]]) });
  ok(JSON.stringify(types(h1c)) === JSON.stringify(['closed:needed>closed']) && /moved to ghcr\.io\/example\/app101 1\.3\.0 before it closed/.test(h1c.events[0].reason) && h1c.notes.unrecorded.some(x => x.item === newer && /no edge from first sight to closed/.test(x.why)),
    'H1: moved to a newer version and then closed: the old item closes as replaced; the newer one, never seen open, is named (the format has no edge for it)', JSON.stringify(h1c.notes.unrecorded));
  const h1u = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), scan: scanOf([mergedPr(101, 10, { to: '1.3.0', mergeCommit: null })]) });
  ok(h1u.events.length === 0 && h1u.notes.unread.some(x => x.pr === 101), 'H1: a newer version merged whose commit was not read: nothing yet, not even the old item\'s close');
  for (const [who, kind] of [['app/haynes-ops-bot', 'shepherd'], ['app/haynes-dev-bot', 'hand'], ['thaynes43', 'person'], ['app/github-actions', 'unknown']]) {
    const p = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), scan: scanOf([mergedPr(101, 10, { mergedBy: { login: who } })]) });
    ok(p.events[0]?.actor.kind === kind && p.events[0].actor.login === H.normLogin(who) && RF.checkEvent(p.events[0]).length === 0, `tick: merged by ${who} is actor ${kind}, login kept`, JSON.stringify(p.events[0]?.actor));
  }
  // M3: closed, by whom it was closed; an unread closer writes nothing
  const p7 = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, closedFate(101)]]) });
  ok(JSON.stringify(types(p7)) === JSON.stringify(['closed:needed>closed']) && p7.events[0].actor.kind === 'renovate' && /closed without a merge by renovate\[bot\]/.test(p7.events[0].reason) && p7.terminals[0]?.terminal.type === 'closed', 'M3: a PR closed without a merge: closed, by who closed it');
  const p7u = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, closedFate(101, { closedBy: null, closed_by_read: false })]]) });
  ok(p7u.events.length === 0 && p7u.notes.unread.some(x => x.pr === 101 && /who closed it could not be read/.test(x.why)), 'M3: who closed it could not be read: no event this tick (never the lane as the closer)');
  const sh = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, closedFate(101, { closedBy: 'haynes-ops-bot[bot]' })]]) });
  ok(JSON.stringify(types(sh)) === JSON.stringify(['closed:needed>closed']) && sh.events[0].actor.kind === 'shepherd' && sh.events[0].actor.login === 'haynes-ops-bot[bot]' && RF.checkEvent(sh.events[0]).length === 0,
    'format point 8: a close by the shepherd is recorded as the shepherd\'s', JSON.stringify(sh.events[0]));
  const ga = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, closedFate(101, { closedBy: 'github-actions[bot]' })]]) });
  ok(ga.events[0]?.actor.kind === 'unknown' && ga.events[0].actor.login === 'github-actions[bot]', 'format point 9: closed by another bot: actor unknown (not established), its login kept');
  ok(plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, null]]) }).notes.unread.some(x => x.pr === 101), 'tick: a PR that left the open list and cannot be read: no event');
  ok(plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15) }).notes.deferred.some(x => x.pr === 101), 'L4: a PR whose state was not read this tick (budget) is deferred, no event');
  ok(plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), fates: new Map([[101, { ...closedFate(101), state: 'OPEN' }]]) }).notes.still_open.some(x => x.pr === 101), 'tick: open but not listed: no event');
  ok(JSON.stringify(types(plan(p7.doc, { records: [a, b, c], openPrs: [101, 102, 103], at: at(30) }))) === JSON.stringify(['observed:closed>needed']), 'tick: a reopened PR observes its closed item again');
  const fi = { schema: 'haynes.upgrade-lane/v1', pr: 104, lane: 'BLOCKED', class: 'facts-incomplete', reason: 'read failed', update_type: 'unknown', rules: [], checks: {}, targets: [] };
  ok(plan(p1.doc, { records: [a, b, c, fi], openPrs: [101, 102, 103, 104], at: at(15) }).events.length === 0, 'tick: a record whose facts could not be read writes nothing');
  // two open PRs that carry the same item: no flip-flop, and an unreadable lower PR changes nothing (L7)
  const twin = rec(105, { pkg: a.package, app: 101, lane: 'LANE-B-AGENT', class: 'rule-agent' });
  const p10 = plan(p1.doc, { records: [twin, a, b, c], openPrs: [101, 102, 103, 105], at: at(15) });
  ok(p10.events.length === 0 && plan(p10.doc, { records: [a, twin, b, c], openPrs: [101, 102, 103, 105], at: at(30) }).events.length === 0, 'tick: two open PRs that carry the same item write one record and do not flip-flop');
  const fi101 = { ...fi, pr: 101 };
  const p11 = plan(p10.doc, { records: [fi101, twin, b, c], openPrs: [101, 102, 103, 105], at: at(45) });
  ok(p11.events.length === 0 && p11.notes.shared_item.some(x => x.pr === 105 && x.with === 101) && plan(p11.doc, { records: [a, twin, b, c], openPrs: [101, 102, 103, 105], at: at(60) }).events.length === 0,
    'L7: a transient facts-incomplete on the lower PR does not hand the item to the higher one (no events either way)', JSON.stringify(p11.notes.shared_item));
  const again = plan(p6.doc, { records: [rec(106, { pkg: a.package, app: 101 })], openPrs: [106], at: at(30) });
  ok(again.events.length === 0 && again.notes.not_observed.some(x => x.pr === 106 && x.state === 'merged_unverified'), 'tick: a new PR for an item already merged writes no observed event');
}

// ── 3. live merge-step events ───────────────────────────────────────────────────
{
  const x = rec(201);
  const base = plan(withMarker(H.emptyDoc()), { records: [x], openPrs: [201] });
  const v = (verdict, extra = {}) => ({ pr: 201, head: x.head, class: 'cluster-change', chosen: true, mode: 'live', verdict, pr_refusals: [], lane_refusals: [], merge_call: 'gh pr merge 201 (exit 0)', ...extra });
  const pm = plan(base.doc, { records: [x], openPrs: [201], at: at(15), verdict: v('merged', { merged: { merge_commit: sha('d'), merged_at: at(15) } }) });
  ok(JSON.stringify(types(pm)) === JSON.stringify(['merge-attempted:needed>in_progress', 'merged:in_progress>merged_unverified']) && pm.terminals[0]?.terminal.type === 'merged', 'live: a merge verdict writes merge-attempted and merged, and is owed to the PR record');
  ok(plan(base.doc, { records: [x], openPrs: [201], at: at(15), verdict: { ...v('refused'), mode: 'dryrun' } }).events.length === 0, 'live: a dry-run verdict writes nothing');
  ok(plan(base.doc, { records: [x], openPrs: [201], at: at(15), verdict: v('refused', { lane_refusals: ['class not allowlisted'] }) }).events.length === 0, 'live: a lane refusal writes nothing');
  const r1 = plan(base.doc, { records: [x], openPrs: [201], at: at(15), verdict: v('refused', { pr_refusals: ['head behind main'] }) });
  const r2 = plan(r1.doc, { records: [x], openPrs: [201], at: at(30), verdict: v('refused', { pr_refusals: ['head behind main'] }) });
  const r3 = plan(r2.doc, { records: [x], openPrs: [201], at: at(45), verdict: v('refused', { pr_refusals: ['a check is running'] }) });
  ok(r1.events.length === 2 && r2.events.length === 0 && r2.notes.collapsed.length === 1 && r3.events.length === 2 && r3.events[0].attempt === 2, 'live: a refusal repeated at the same head for the same reasons is recorded once');
  // M4: a merge by the lane owes verification: its merged_unverified is never forgotten
  ok(!H.forgettable(H.replay(pm.doc).items.get(itemOf(x)).item) && H.forgettable(H.replay(plan(base.doc, { records: [], openPrs: [], at: at(15), scan: scanOf([mergedPr(201, 10)]) }).doc).items.get(itemOf(x)).item),
    'M4: merged_unverified is forgettable only when someone other than the lane merged it');
}

// ── 4. items by the lane's route, the backfill, the comparison ───────────────────────
{
  // H2: for the 30 real PRs of the 2026-11-09 queue, the item the backfill names from the PR
  // (its package table, labels, title, files) is the item the lane names from its record
  let same = 0;
  for (const p of queue.prs) {
    const f = structuredClone(p.facts);
    const lane = RF.fromLaneRecord(L.classify(f, rules, { now: Date.parse(queue.now), holdRules }), { repo: REPO, observed_at: queue.now }).id;
    const back = H.laneItem({ number: f.number, title: f.title, labels: f.labels.map(name => ({ name })), files: f.files.map(path => ({ path })), body: table(f.packages) }, REPO, rules, queue.now);
    if (back.id === lane && back.basis === 'package-table') same++; else console.log(`     #${f.number}: backfill ${back.id} (${back.basis}), lane ${lane}`);
  }
  ok(same === queue.prs.length, `H2: a backfilled item's id equals the lane's id for the same PR (${same} of ${queue.prs.length} real PRs of the 2026-11-09 queue)`);
  const fx = fixture.record, ev0 = fx.events[0];
  const e4817 = { number: 4817, title: fx.item.carrier.title, author: { login: 'app/renovate' }, mergedAt: '2026-11-11T08:49:05Z', mergedBy: { login: 'app/renovate' }, labels: [{ name: 'renovate/container' }, { name: 'type/patch' }], mergeCommit: { oid: ev0.evidence.merge_commit }, headRefOid: fx.item.carrier.head, body: table(fx.item.item.packages), files: fx.item.carrier.files.map(path => ({ path })) };
  const b4817 = H.laneItem(e4817, REPO, rules, ev0.recorded_at);
  ok(b4817.id === fx.item.id && b4817.desc.to === '2.2.20' && fx.item.available.version === '2.2.20', 'H2: PR 4817 names the format fixture\'s item (corrected to the lane\'s route: 2.2.20 from the package table, not the title\'s v2.2.20)', JSON.stringify(b4817));
  const pf = plan(H.emptyDoc(), { at: ev0.recorded_at, backfilling: true, scan: scanOf([e4817], '2026-10-12T15:00:00.000Z', ev0.recorded_at) });
  ok(pf.events.length === 1 && pf.events[0].id === ev0.id && RF.replay({ ...fx.item, state: null }, [pf.events[0]]).errors.length === 0, 'H2: and derives the fixture\'s event, which replays onto its item');
  const byTitle = H.laneItem({ ...e4817, body: undefined }, REPO, rules, at(0));
  ok(byTitle.basis === 'title' && byTitle.desc.basis === 'title' && byTitle.id !== b4817.id, 'H2: with no body read, an item is named from the title and marked basis title');
  ok(plan(H.emptyDoc(), { backfilling: true, scan: scanOf([{ ...mergedPr(301, -100), body: undefined }]) }).title_items === 1, 'H2: the plan counts the items named from a title');
  // the backfill: Renovate merges, a shared version, a group, a revert
  const list = [mergedPr(301, -3000), mergedPr(302, -2000), { ...mergedPr(303, -1000), title: 'feat(deps): update dev-env image toolchain group', body: 'no table here' },
    { ...mergedPr(304, -900, { pkg: 'ghcr.io/example/app301', app: 301 }) },
    { number: 311, title: `Revert "${mergedPr(302, 0).title}"`, author: { login: 'thaynes43' }, mergedAt: at(-500), mergedBy: { login: 'thaynes43' }, labels: [], mergeCommit: { oid: sha('8') } }];
  const titles = new Map([[302, mergedPr(302, 0).title]]);
  const p = plan(H.emptyDoc(), { backfilling: true, scan: scanOf(list), reverts: new Map([[311, { targets: [302], titles }]]) });
  const cmp = p.compare;
  ok(p.ok && JSON.stringify(types(p)) === JSON.stringify(['merged:new>merged_unverified', 'merged:new>merged_unverified', 'merged:new>merged_unverified', 'revert-merged:merged_unverified>reverted_unverified']), 'backfill: three Renovate merges and one revert by a person', JSON.stringify(types(p)));
  ok(cmp.github_count === 4 && cmp.listed === 4 && cmp.history_count === 4 && cmp.recorded === 3 && cmp.shared_item.length === 1 && cmp.shared_item[0].pr === 304 && cmp.missing.length === 0 && cmp.match === true && cmp.reverts.titled === 1 && cmp.reverts.recorded === 1 && /github_count .* against history_count/.test(cmp.compared),
    'M2: the comparison: GitHub\'s own count 4 against the 4 the history holds (3 on their own item, 1 through another PR\'s), none missing', JSON.stringify(cmp));
  ok(p.doc.items[H.laneItem(list[2], REPO, rules, at(0)).id]?.name === `${REPO}#303` && p.doc.items[H.laneItem(list[2], REPO, rules, at(0)).id]?.basis === 'title', 'backfill: a PR whose body gives no package table takes the title route (here a group title with no version: <repo>#<pr>), marked basis title');
  ok(p.doc.meta.backfill?.compare?.match === true, 'backfill: the marker is set with its comparison');
  // M2: a list shorter than GitHub's count is a mismatch, whatever the history holds
  const cut = plan(H.emptyDoc(), { backfilling: true, scan: { ...scanOf(list), github_count: 5 } });
  ok(cut.compare.match === false && cut.compare.github_count === 5 && cut.compare.listed === 4, 'M2: GitHub counts 5 and the list holds 4: the comparison fails (the list was cut)', JSON.stringify(cut.compare));
  ok(plan(H.emptyDoc(), { backfilling: true, scan: { ...scanOf(list), github_count: null } }).compare.match === null, 'M2: GitHub\'s count unread: not compared (match null), never true');
  // idempotent
  ok(plan({ ...p.doc, meta: { ...p.doc.meta, backfill: null } }, { backfilling: true, scan: scanOf(list), reverts: new Map([[311, { targets: [302], titles }]]), at: at(5) }).events.length === 0, 'backfill: run again over the same window, it writes nothing (idempotent)');
  ok(plan(p.doc, { scan: scanOf(list), at: at(5) }).events.length === 0 && plan(p.doc, { scan: scanOf(list), at: at(5) }).notes.revert_unmatched.length === 0, 'L6: a catch-up over the same window writes nothing, and a recorded revert is not looked at again');
  // a scan that failed never marks the backfill done (mutation that survived)
  const failed = plan(H.emptyDoc(), { backfilling: true, scan: { ok: false, why: 'unreadable', window: { since: at(-100), until: at(0) } } });
  ok(failed.ok && failed.doc.meta.backfill === null && failed.backfill_complete === false, 'backfill: an unreadable merged list leaves no backfill marker');
  const deferredRevert = plan(H.emptyDoc(), { backfilling: true, scan: scanOf(list) });
  ok(deferredRevert.doc.meta.backfill === null && deferredRevert.notes.deferred.some(x => x.pr === 311), 'L4: a revert left unread by the budget leaves no backfill marker; the next tick backfills again');
  const noCommit = plan(H.emptyDoc(), { backfilling: true, scan: scanOf([mergedPr(401, -100), mergedPr(402, -50, { mergeCommit: null })]) });
  ok(noCommit.compare.match === false && JSON.stringify(noCommit.compare.missing) === '[402]', 'backfill: a merged Renovate PR the history could not record is named missing');
  // L6: a revert's quoted title decides the target, not the first "Reverts #N"
  const two = plan(H.emptyDoc(), { backfilling: true, scan: scanOf(list), reverts: new Map([[311, { targets: [301, 302], titles: new Map([[301, mergedPr(301, 0).title], [302, mergedPr(302, 0).title]]) }]]) });
  ok(two.events.find(e => e.type === 'revert-merged')?.carrier.pr === 302, 'L6: a body that names two PRs: the one whose title the revert quotes');
  const wrong = plan(H.emptyDoc(), { backfilling: true, scan: scanOf(list), reverts: new Map([[311, { targets: [301], titles: new Map([[301, mergedPr(301, 0).title]]) }]]) });
  ok(!wrong.events.some(e => e.type === 'revert-merged') && wrong.notes.revert_unmatched.some(x => /has the title it quotes/.test(x.why)), 'L6: a body whose PR does not have the quoted title: not recorded, named');
  const bot = plan(H.emptyDoc(), { backfilling: true, scan: scanOf([mergedPr(301, -3000), { ...list[4], number: 312, mergedBy: { login: 'app/haynes-ops-bot' }, title: `Revert "${mergedPr(301, 0).title}"` }]), reverts: new Map([[312, { targets: [301], titles: new Map([[301, mergedPr(301, 0).title]]) }]]) });
  ok(bot.notes.unrecorded.some(x => x.type === 'revert-merged'), 'backfill: a revert merged by the shepherd is not recorded, and is named');
  // terminals never come from the backfill (mutation that survived)
  ok(p.terminals.length === 0 && H.terminalsOf(p.doc, new Set()).length === 0, 'L2: backfilled merges are never owed to a PR record (the lane did not watch those PRs)');
  // M4: a merge of a version the history remembers as reverted is visible
  const s = rec(501);
  let d = plan(withMarker(H.emptyDoc()), { records: [s], openPrs: [501], at: at(-60) }).doc;
  const id = itemOf(s);
  const ev = (type, from, to, min, extra) => H.makeEvent({ item_id: id, type, from, to, at: at(min), actor: { kind: 'lane', login: null }, recorded_by: 'lane', attempt: 1, ...extra });
  d = { ...d, events: [...d.events, ev('merge-attempted', 'needed', 'in_progress', -59, { lane: 'A-night', carrier: { repo: REPO, pr: 501 } }), ev('merged', 'in_progress', 'merged_unverified', -58, { carrier: { repo: REPO, pr: 501 }, evidence: { merge_commit: sha('5') } }),
    ev('verification-failed', 'merged_unverified', 'failed', -50, { class: 'not-ready', reason: 'x' }), ev('revert-opened', 'failed', 'reverting', -49, { evidence: { revert_pr: 9001 } }), ev('revert-merged', 'reverting', 'reverted_unverified', -40, { evidence: { revert_commit: sha('6') } }), ev('recovery-verified', 'reverted_unverified', 'reverted', -30, {})] };
  const rm = plan(d, { scan: scanOf([mergedPr(502, -5, { pkg: s.package, app: 501 })]) });
  ok(types(rm).join() === 'merged:reverted>merged_unverified' && rm.events[0].actor.kind === 'renovate' && rm.notes.remembered_merges.some(x => x.pr === 502 && x.state === 'reverted') && !rm.doc.meta.remembered_merges, 'format point 7: a merge of a version remembered as reverted is recorded as an event (merged, from reverted), no meta workaround', JSON.stringify(types(rm)));
  ok(H.historyError({ write: 'written', remembered_merges: rm.notes.remembered_merges }) && /MERGED WHILE REMEMBERED: #502 \(reverted\)/.test(H.historyLine({ write: 'written', events: 1, remembered_merges: rm.notes.remembered_merges })), 'format point 7: and the tick that sees it logs it at ERROR level');
  ok(!H.forgettable(H.replay(rm.doc).items.get(id).item), 'format point 6/7: an item that was reverted is never forgotten, even after someone merged the version again');
  // M1: a list at the search limit is split; a list still cut after the splits is refused
  const calls = [];
  let seq = 1000;
  const fake = n => (cmd, argv) => { calls.push(argv.join(' ')); if (argv[0] === 'api') return JSON.stringify({ total_count: n, incomplete_results: false }); const q = argv[argv.indexOf('--search') + 1]; if (q.startsWith('Revert')) return '[]'; const [s0, u0] = q.split('merged:')[1].split('..'); const span = Date.parse(u0) - Date.parse(s0); return JSON.stringify(Array.from({ length: span > 15 * 864e5 ? cfg.max_search_results : 3 }, () => ({ ...mergedPr(seq++, -1), mergedAt: s0 }))); };
  const big = H.readMerged(REPO, at(-30 * 1440), at(0), cfg, fake(6), H.makeBudget(cfg), AUTHORS);
  ok(big.ok && big.splits >= 1 && big.list.length === 6 && calls.some(x => x.includes('author:app/renovate merged:')) && calls.filter(x => x.includes('--search')).every(x => /author:app\/renovate|Revert in:title/.test(x)), 'M1: only Renovate\'s PRs and the revert candidates are listed; a list at the limit is split in halves', JSON.stringify({ ok: big.ok, splits: big.splits, n: big.list?.length }));
  ok(H.readMerged(REPO, at(-30 * 1440), at(0), cfg, () => JSON.stringify(Array.from({ length: cfg.max_search_results }, (_, i) => mergedPr(2000 + i, -1))), H.makeBudget(cfg), AUTHORS).ok === false, 'M1: a list still at the limit after the splits is refused, never taken as complete');
  ok(big.github_count === 6, 'M2: GitHub\'s own count is read separately (search total_count)');
  // L4: the budget stops per-PR reads, and the tick's time stops every read
  let tnow = 0;
  const bud = H.makeBudget({ ...cfg, max_pr_reads_per_tick: 2 }, () => tnow, 0);
  ok(bud.pr() && bud.pr() && !bud.pr() && /max_pr_reads_per_tick/.test(bud.stopped), 'L4: at most max_pr_reads_per_tick per-PR reads');
  const bud2 = H.makeBudget(cfg, () => tnow, 0); tnow = cfg.time_budget_seconds * 1e3;
  ok(!bud2.time() && !bud2.pr() && /time_budget_seconds/.test(bud2.stopped) && H.readMerged(REPO, at(-10), at(0), cfg, () => { throw new Error('no read expected'); }, bud2, AUTHORS).ok === false, 'L4: no read starts once the tick has run time_budget_seconds');
}

// ── 5. rotation: 5,000 events ────────────────────────────────────────────────────
{
  const s = rec(500);
  let doc = plan(withMarker(H.emptyDoc()), { records: [s], openPrs: [500], at: at(-60 * 1440) }).doc;
  const sid = itemOf(s);
  const ev = (type, from, to, min, extra, item = sid, n = 1) => H.makeEvent({ item_id: item, type, from, to, at: at(min), actor: { kind: 'lane', login: null }, recorded_by: 'lane', attempt: n, ...extra });
  doc = { ...doc, events: [...doc.events, ev('merge-attempted', 'needed', 'in_progress', -59 * 1440, { lane: 'A-night', carrier: { repo: REPO, pr: 500 } }), ev('merged', 'in_progress', 'merged_unverified', -59 * 1440 + 1, { carrier: { repo: REPO, pr: 500 }, evidence: { merge_commit: sha('5') } }),
    ev('verification-failed', 'merged_unverified', 'failed', -59 * 1440 + 30, { class: 'not-ready', reason: 'HelmRelease not Ready' }), ev('revert-opened', 'failed', 'reverting', -59 * 1440 + 31, { evidence: { revert_pr: 9001 } }),
    ev('revert-merged', 'reverting', 'reverted_unverified', -59 * 1440 + 40, { evidence: { revert_commit: sha('6') } }), ev('recovery-verified', 'reverted_unverified', 'reverted', -59 * 1440 + 60, {})] };
  // an item the lane merged whose verification is owed (merged_unverified by the lane)
  const lm = rec(504);
  doc = plan(doc, { records: [lm], openPrs: [504], at: at(-59 * 1440 + 100) }).doc;
  const lid = itemOf(lm);
  doc = { ...doc, events: [...doc.events, ev('merge-attempted', 'needed', 'in_progress', -59 * 1440 + 101, { lane: 'A-night', carrier: { repo: REPO, pr: 504 } }, lid), ev('merged', 'in_progress', 'merged_unverified', -59 * 1440 + 102, { carrier: { repo: REPO, pr: 504 }, evidence: { merge_commit: sha('7') } }, lid)] };
  const o = rec(501), cl = rec(502);
  const po = plan(doc, { records: [o, cl], openPrs: [501, 502], at: at(-58 * 1440) });
  doc = plan(po.doc, { records: [o], openPrs: [501], at: at(-58 * 1440 + 15), fates: new Map([[502, closedFate(502, { closedAt: at(-58 * 1440 + 10) })]]) }).doc;
  const list = Array.from({ length: 5000 }, (_, i) => mergedPr(10000 + i, -57 * 1440 + i * 15, { pkg: `ghcr.io/example/bulk${i}`, to: `1.${i}.0` }));
  const big = plan(doc, { records: [o], openPrs: [501], scan: scanOf(list, at(-57 * 1440), at(0)) });
  const m = H.historyManifest(big.doc, '7');
  ok(big.ok && big.events.length === 5000, 'rotation: 5,000 new events derived', big.why || big.events.length);
  ok(H.sizeOf(m) <= cfg.max_bytes && Buffer.byteLength(JSON.stringify(m)) < 1024 * 1024, `rotation: the history stays under its ${cfg.max_bytes}-byte cap (${H.sizeOf(m)} bytes of data, ${Buffer.byteLength(JSON.stringify(m))} bytes as a request)`);
  ok(H.sizeOf(m) > cfg.max_bytes * 0.9, `rotation: and does not drop much more than it must (${H.sizeOf(m)} bytes kept)`);
  const after = H.replay(big.doc);
  ok(after.errors.length === 0 && big.rotation.dropped > 0, 'rotation: what is left replays from the bases', after.errors[0]);
  ok(!big.doc.events.some(e => e.item_id === sid) && big.doc.items[sid]?.base?.state === 'reverted' && after.items.get(sid).item.state === 'reverted', 'rotation: the reverted item keeps its state after its events rotated out');
  ok(!big.doc.events.some(e => e.item_id === lid) && big.doc.items[lid]?.base?.state === 'merged_unverified' && big.doc.items[lid].base.by === 'lane', 'M4: a merge the lane made, verification owed, keeps its place after its events rotated out', JSON.stringify(big.doc.items[lid]));
  ok(after.items.get(itemOf(o))?.item.state === 'needed', 'rotation: an open item keeps its place');
  ok(!big.doc.items[itemOf(cl)] && !after.items.has(itemOf(cl)), 'rotation: a closed item with no event left is forgotten');
  const back = plan(big.doc, { records: [rec(503, { pkg: s.package, app: 500 })], openPrs: [503, 501], at: at(15) });
  ok(back.events.length === 0 && back.notes.not_observed.some(x => x.pr === 503 && x.state === 'reverted'), 'rotation: a new PR for the reverted version is not observed as needed: the version stays remembered');
  ok(H.parseDoc({ metadata: { resourceVersion: '7' }, data: m.data }).ok, 'rotation: the rotated object parses back');
  console.log(`rotation: 5,000 merges; ${big.rotation.dropped} rotated out, ${big.doc.events.length} kept, ${Object.keys(big.doc.items).length} items; ${H.sizeOf(m)} of ${cfg.max_bytes} bytes; ${Math.round(Buffer.byteLength(m.data.events) / big.doc.events.length)} bytes per stored event line`);
}

// ── 6. the writes ─────────────────────────────────────────────────────────────
// a fake API server for the two ConfigMaps: create-on-apply, a write at a resourceVersion
const api = () => {
  const objs = { 'upgrade-ledger': null, 'upgrade-ledger-marker': null };
  let rv = 100;
  const writes = [];
  const apply = (m, mgr) => {
    writes.push(mgr);
    const n = m.metadata.name, cur = objs[n];
    if (mgr === H.INIT_MANAGER) { if (!cur) objs[n] = { metadata: { name: n, resourceVersion: String(++rv) }, data: {} }; return { ok: true, rv: objs[n].metadata.resourceVersion, conflict: false, hasData: H.KEYS.some(k => objs[n].data?.[k] !== undefined) }; }
    if (mgr === H.MANAGER && (!cur || m.metadata.resourceVersion !== cur.metadata.resourceVersion)) return { ok: false, conflict: true, detail: 'conflict (HTTP 409)', raw: 'Error from server (Conflict)' };
    objs[n] = { metadata: { name: n, resourceVersion: String(++rv) }, data: structuredClone(m.data) };
    return { ok: true, rv: objs[n].metadata.resourceVersion, conflict: false };
  };
  const run = (cmd, argv) => {
    if (cmd === 'kubectl' && argv[0] === 'get') { const n = argv[argv.indexOf('--field-selector') + 1].split('=')[1]; return JSON.stringify({ items: objs[n] ? [objs[n]] : [] }); }
    if (cmd === 'gh' && argv[1] === 'list') return '[]';
    if (cmd === 'gh' && argv[0] === 'api' && argv[1].startsWith('search/')) return JSON.stringify({ total_count: 0, incomplete_results: false });
    return null;
  };
  return { apply, run, objs, writes, get: n => objs[n || 'upgrade-ledger'] };
};
const phase = (f, recs, o = {}) => H.historyPhase({ rules, run: f.run, env: {}, repo: REPO, at: at(o.min || 0), records: recs, openPrs: recs.map(r => r.pr), verdict: null, write: true, apply: f.apply, ...o });
{
  // the first tick: the empty create, the events at its version, then the marker
  const f = api();
  const t1 = phase(f, [rec(601)]);
  const mk = JSON.parse(f.get('upgrade-ledger-marker').data.marker);
  ok(t1.summary.written && JSON.stringify(f.writes) === JSON.stringify([H.INIT_MANAGER, H.MANAGER, H.MARKER_MANAGER]) && mk.schema === H.MARKER_SCHEMA && mk.created_at === at(0) && mk.backfilled_at === at(0) && t1.summary.marker === 'written',
    'M5: the first tick creates the history, writes its events and backfill, then the marker (created, backfilled)', JSON.stringify({ w: f.writes, mk }));
  ok(phase(f, [rec(601)], { min: 15 }).summary.write === 'not-needed' && f.writes.length === 3, 'M5: an unchanged tick writes neither the history nor the marker');
  // M5: the history is lost (deleted, or emptied): nothing is written, every tick says so
  for (const [what, lose] of [['deleted', () => { f.objs['upgrade-ledger'] = null; }], ['emptied', () => { f.objs['upgrade-ledger'] = { metadata: { name: 'upgrade-ledger', resourceVersion: '999' }, data: {} }; }]]) {
    lose();
    const n0 = f.writes.length;
    const t = phase(f, [rec(601), rec(602)], { min: 30 });
    ok(t.summary.write === 'stuck' && t.summary.lost?.marker && /the history was lost: upgrade-ledger-marker says a history exists \(created .*backfilled .*\), but upgrade-ledger is (absent|empty)\. Nothing is written until a person restores upgrade-ledger or deletes upgrade-ledger-marker/.test(t.summary.why_not) && f.writes.length === n0 && H.historyError(t.summary),
      `M5: a ${what} history with its marker left: nothing written, a stuck ERROR naming the two ways out`, JSON.stringify(t.summary.why_not));
    ok(phase(f, [rec(601)], { min: 45 }).summary.write === 'stuck', `M5: and the same on the next tick (${what})`);
  }
  // clearing the marker starts a new history (and a new backfill)
  f.objs['upgrade-ledger-marker'] = null; f.objs['upgrade-ledger'] = null;
  ok(phase(f, [rec(601)], { min: 60 }).summary.written && f.get('upgrade-ledger-marker'), 'M5: with the marker deleted, the next tick starts a new history and writes a new marker');
  const bad = api(); bad.objs['upgrade-ledger-marker'] = { metadata: { name: 'upgrade-ledger-marker', resourceVersion: '5' }, data: { marker: 'garbage' } };
  ok(phase(bad, [rec(601)]).summary.write === 'stuck' && bad.writes.length === 0, 'M5: a marker that is not one is refused (fail closed): nothing written');
  // two writers overlap: the second conflicts and writes nothing; its next tick writes its events
  const g = api();
  phase(g, [rec(611)]);
  const snap = structuredClone(g.get());
  const runAt = o => (cmd, argv) => (cmd === 'kubectl' && argv[0] === 'get' && argv.includes('metadata.name=upgrade-ledger') ? JSON.stringify({ items: [o] }) : g.run(cmd, argv));
  const A = H.historyPhase({ rules, run: runAt(snap), env: {}, repo: REPO, at: at(15), records: [rec(611), rec(612)], openPrs: [611, 612], verdict: null, write: true, apply: g.apply });
  const B = H.historyPhase({ rules, run: runAt(snap), env: {}, repo: REPO, at: at(16), records: [rec(611), rec(613)], openPrs: [611, 613], verdict: null, write: true, apply: g.apply });
  ok(A.summary.written && B.summary.write === 'conflict' && B.summary.events === 0, 'write: two writers read the same version; the second conflicts and writes nothing');
  phase(g, [rec(611), rec(612), rec(613)], { min: 30 });
  const ev = g.get().data.events.trim().split('\n').map(JSON.parse);
  ok([611, 612, 613].every(pr => ev.some(e => e.type === 'observed' && e.carrier.pr === pr)) && ev.length === 3, 'write: its next tick writes the lost events: every first sighting is in the history, once');
  // two first writers: the second's empty create meets the first one's events
  const h = api();
  const empty = (cmd, argv) => (cmd === 'kubectl' && argv[0] === 'get' ? JSON.stringify({ items: [] }) : h.run(cmd, argv));
  H.historyPhase({ rules, run: empty, env: {}, repo: REPO, at: at(0), records: [rec(1101)], openPrs: [1101], verdict: null, write: true, apply: h.apply });
  const second = H.historyPhase({ rules, run: empty, env: {}, repo: REPO, at: at(1), records: [rec(1102)], openPrs: [1102], verdict: null, write: true, apply: h.apply });
  ok(second.summary.write === 'conflict' && /created upgrade-ledger with events after this tick read it absent/.test(second.summary.why_not) && h.get().data.events.trim().split('\n').length === 1, 'write: a second first writer whose create meets the first one\'s events writes nothing');
  // a failed write: reported in the fixed vocabulary; the next tick writes the same events
  const k = api();
  const fail = H.historyPhase({ rules, run: k.run, env: {}, repo: REPO, at: at(0), records: [rec(701)], openPrs: [701], verdict: null, write: true, apply: (m, mgr) => (mgr === H.INIT_MANAGER ? k.apply(m, mgr) : { ok: false, conflict: false, detail: 'refused by the API server (Forbidden)', raw: 'Error from server (Forbidden): secret' }) });
  ok(fail.summary.write === 'failed' && fail.summary.derived === 1 && fail.summary.events === 0 && fail.summary.terminals.length === 0 && !/secret/.test(fail.summary.why_not) && /^FAILED: 1 event derived \(observed 1\), none written/.test(H.historyLine(fail.summary)), 'write: a failed write is reported, nothing written, no terminal offered');
  ok(phase(k, [rec(701)], { min: 15 }).summary.events === 1, 'write: the next tick writes the event the failed one derived');
  // L1: a history that cannot be read, does not replay, a bad config, over the cap: stuck, ERROR
  const corrupt = { metadata: { name: 'upgrade-ledger', resourceVersion: '9' }, data: { meta: JSON.stringify({ schema: H.HISTORY_SCHEMA }), items: '{}', events: '{"item_id":"x","type":"observed"}\n' } };
  const one = x => (cmd, argv) => (cmd === 'kubectl' ? JSON.stringify({ items: argv.includes('metadata.name=upgrade-ledger') ? [x] : [] }) : '[]');
  let wrote = 0;
  const noWrite = () => { wrote++; return { ok: true, rv: '10' }; };
  const cr = H.historyPhase({ rules, run: one(corrupt), env: {}, repo: REPO, at: at(0), records: [rec(801)], openPrs: [801], verdict: null, write: true, apply: noWrite });
  ok(wrote === 0 && cr.summary.write === 'stuck' && H.historyError(cr.summary) && /data.events line 1/.test(cr.summary.why_not), 'L1: a corrupt history is stuck (ERROR) and never overwritten');
  const broken = { ...corrupt, data: { meta: JSON.stringify({ schema: H.HISTORY_SCHEMA }), items: '{}', events: JSON.stringify(H.pack(H.makeEvent({ item_id: 'renovate-pr:' + 'a'.repeat(24), type: 'closed', from: 'needed', to: 'closed', at: at(0), actor: { kind: 'lane' }, recorded_by: 'lane', reason: 'x' }))) + '\n' } };
  const nr = H.historyPhase({ rules, run: one(broken), env: {}, repo: REPO, at: at(0), records: [], openPrs: [], verdict: null, write: true, apply: noWrite });
  ok(wrote === 0 && nr.summary.write === 'stuck' && /does not replay/.test(nr.summary.why_not), 'L1: a history that does not replay is stuck (ERROR)');
  ok(H.historyPhase({ rules: { ...rules, night: { ...rules.night, history: { ...rules.night.history, max_bytes: 1 } } }, run: api().run, env: {}, repo: REPO, at: at(0), records: [], openPrs: [], verdict: null, write: true, apply: noWrite }).summary.write === 'stuck', 'L1: a bad config is stuck (ERROR)');
  ok(H.historyError({ write: 'stuck' }) && H.historyError({ write: 'failed' }) && H.historyError({ write: 'conflict' }) && !H.historyError({ write: 'not-needed' }) && !H.historyError({ write: 'written' }), 'L1: every stuck or unwritten outcome is an ERROR line; written and not-needed are not');
  const lr = H.historyPhase({ rules, run: api().run, env: {}, repo: REPO, at: at(0), records: [rec(901)], openPrs: [901], verdict: null, write: false, apply: noWrite });
  ok(wrote === 0 && lr.summary.write === 'planned', 'write: a local run plans and writes nothing');
}

// ── 7. terminal records ────────────────────────────────────────────────────────
{
  const rcd = M.recordConfig(rules);
  const pub = M.projectRecord({ schema: 'haynes.upgrade-lane/v1', pr: 4900, head: sha('1'), lane: 'LANE-A', class: 'cluster-change', terminal: null }, rcd);
  const { terminal, ...old } = pub;
  ok(M.recordContentKey(pub) === M.recordContentKey(old), 'record: a null terminal compares equal to a record written before the field existed');
  const p6 = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), scan: scanOf([mergedPr(101, 10)]) });
  const t = p6.terminals[0];
  ok(plan(p6.doc, { records: [b, c], openPrs: [102, 103], at: at(15 + 7 * 1440) }).terminals[0]?.terminal.event === t.terminal.event, 'L2: the terminal stays owed on later ticks, a week later too (no clock)');
  const marked = H.markMirrored(p6.doc, t.items);
  ok(marked.marked === 1 && plan(marked.doc, { records: [b, c], openPrs: [102, 103], at: at(30) }).terminals.length === 0, 'L2: once the history marks it mirrored, it is no longer owed');
  // commitMirrors: marks what the writer reports updated, current or with no record; keeps a denial as the mirrors' halt
  const f = api();
  phase(f, [b, c]);
  const ctx = { doc: p6.doc, rv: f.get().metadata.resourceVersion };
  f.objs['upgrade-ledger'] = { metadata: { name: 'upgrade-ledger', resourceVersion: ctx.rv }, data: H.renderData(p6.doc) };
  const cm = H.commitMirrors({ ctx, terminals: p6.terminals, result: { updated: [101] }, halt: null, at: at(20), env: {}, apply: f.apply });
  const after = H.parseDoc(f.get()).doc;
  ok(cm.written && after.items[t.terminal.item].mirrored === t.terminal.event, 'L2: commitMirrors marks the terminal its record now carries', JSON.stringify(cm));
  const ctx2 = { doc: after, rv: f.get().metadata.resourceVersion };
  const ch = H.commitMirrors({ ctx: ctx2, terminals: [], result: {}, halt: { why: 'denied' }, at: at(25), env: {}, apply: f.apply });
  ok(ch.written && H.parseDoc(f.get()).doc.meta.mirror_halt?.why === 'denied', 'L3: a denial on a mirror is kept as the mirrors\' own halt (meta.mirror_halt)');
  // the writer: edit only, never a new comment
  const own = [{ id: 77, user: { login: rcd.author.login, type: rcd.author.type }, body: M.renderRecord(pub, rcd) }];
  const runC = list => (cmd, argv) => (cmd === 'gh' && argv.some(x => /issues\/\d+\/comments/.test(x)) ? JSON.stringify([list]) : null);
  const term = { ...t.terminal };
  const t1 = H.terminalRecordItems([{ pr: 4900, terminal: term, items: [] }], [], rcd, at(0), runC(own), REPO, cfg, null);
  ok(t1.items.length === 1 && M.writePrRecords({ items: t1.items, cfg: rcd, run: () => null, env: {}, live: false }).would_update.includes(4900), 'record: a PR with its record: one edit planned');
  const t2 = H.terminalRecordItems([{ pr: 4901, terminal: term, items: [] }], [], rcd, at(0), runC([]), REPO, cfg, null);
  const w2 = M.writePrRecords({ items: t2.items, cfg: rcd, run: () => null, env: {}, live: true, write: () => { throw new Error('no write expected'); } });
  ok(w2.no_record.includes(4901) && w2.github_writes === 0, 'record: a PR with no lane record gets no new comment');
  const many = Array.from({ length: cfg.max_mirrors_per_tick + 3 }, (_, i) => ({ pr: 5000 + i, terminal: term, items: [] }));
  const tm = H.terminalRecordItems(many, [], rcd, at(0), runC([]), REPO, cfg, null);
  ok(tm.items.length === cfg.max_mirrors_per_tick && tm.deferred.length === 3, 'L2: at most max_mirrors_per_tick mirrors per tick; the rest wait');
}

// ── 8. the readers, directly ─────────────────────────────────────────────────────
{
  const runV = map => (cmd, argv) => { const k = `${cmd} ${argv.slice(0, 3).join(' ')}`; for (const [re, v] of map) if (re.test(k)) return typeof v === 'function' ? v(argv) : v; return null; };
  const view = o => JSON.stringify({ number: 7, state: 'CLOSED', title: 't', author: { login: 'app/renovate' }, mergedAt: null, mergedBy: null, mergeCommit: null, closedAt: at(0), headRefOid: sha('1'), labels: [], body: 'b', files: [], ...o });
  const closedRead = H.readFate(REPO, 7, runV([[/^gh pr view 7/, view()], [/^gh api repos\/thaynes43\/haynes-ops\/issues\/7$/, JSON.stringify({ closed_by: { login: 'renovate[bot]' } })]]));
  ok(closedRead.state === 'CLOSED' && closedRead.closedBy === 'renovate[bot]' && closedRead.closed_by_read === true && closedRead.body === 'b', 'readFate: a closed PR with its closer and the facts its item is named by');
  const closedUnread = H.readFate(REPO, 7, runV([[/^gh pr view 7/, view()]]));
  ok(closedUnread.state === 'CLOSED' && closedUnread.closed_by_read === false, 'readFate: a closer that cannot be read is said to be unread');
  ok(H.readFate(REPO, 7, runV([[/^gh pr view 7/, view({ state: 'MERGED', mergedAt: at(0), mergedBy: { login: 'app/renovate' }, mergeCommit: { oid: sha('2') } })]])).closed_by_read === null, 'readFate: a merged PR needs no closer');
  ok(H.readFate(REPO, 7, runV([[/^gh pr view 7/, 'not json']])) === null && H.readFate(REPO, 7, runV([[/^gh pr view 7/, view({ state: 'WEIRD' })]])) === null, 'readFate: an unreadable or unknown state is null');
  const rt = body => H.readRevertTargets(REPO, 9, runV([[/^gh pr view 9/, JSON.stringify({ body })]]));
  ok(JSON.stringify(rt('Reverts thaynes43/haynes-ops#4817')) === '[4817]' && JSON.stringify(rt('Reverts #12 and Reverts #13')) === '[12,13]', 'readRevertTargets: this repository\'s PRs, every one named');
  ok(JSON.stringify(rt('Reverts someone/else#4817')) === '[]', 'readRevertTargets: a PR of another repository is not a target (mutation that survived)');
  ok(H.readRevertTargets(REPO, 9, () => null) === null, 'readRevertTargets: an unreadable body is null');
  ok(H.readCount(REPO, 'author:app/renovate merged:a..b', runV([[/^gh api search\/issues/, JSON.stringify({ total_count: 12, incomplete_results: false })]])) === 12 && H.readCount(REPO, 'q', runV([[/^gh api search\/issues/, JSON.stringify({ total_count: 12, incomplete_results: true })]])) === null, 'readCount: GitHub\'s total_count; an incomplete count is no count');
}

// ── 9. size ─────────────────────────────────────────────────────────────────────
{
  const p = plan(withMarker(H.emptyDoc()), { records: [rec(1001, { reason: 'x'.repeat(400) })], openPrs: [1001], scan: scanOf([mergedPr(1002, -10)]) });
  ok(p.events.every(e => !e.reason || e.reason.length <= cfg.max_reason_chars), 'size: event reasons are cut to max_reason_chars');
  const lines = H.renderData(p.doc).events.trim().split('\n');
  ok(lines.every(l => !/"schema"|"id"|"login":null/.test(l)) && lines.map(l => H.unpack(JSON.parse(l))).every((e, i) => e.id === p.events[i].id && RF.checkEvent(e).length === 0), 'size: a stored line leaves out schema, id and a null login; unpack restores the event');
  console.log(`size: one observed line ${Buffer.byteLength(lines[0])} bytes (a ${cfg.max_reason_chars}-character reason), one merged line ${Buffer.byteLength(lines[1])} bytes`);
}

// ── 10. the second review (LOW points on bac73879) ──────────────────────────────────
{
  // 1: a split boundary: the second half starts a millisecond after the middle
  const since = at(-30 * 1440), until = at(0);
  const mid = new Date(Math.floor((Date.parse(since) + Date.parse(until)) / 2)).toISOString();
  const atMid = { ...mergedPr(7001, 0), mergedAt: mid }, after = { ...mergedPr(7002, 0), mergedAt: new Date(Date.parse(mid) + 1).toISOString() };
  const runB = (cmd, argv) => {
    if (argv[0] === 'api') return JSON.stringify({ total_count: 2, incomplete_results: false });
    const q = argv[argv.indexOf('--search') + 1];
    if (q.startsWith('Revert')) return '[]';
    const [s0, u0] = q.split('merged:')[1].split('..');
    if (s0 === since && u0 === until) return JSON.stringify(Array.from({ length: cfg.max_search_results }, (_, i) => mergedPr(8000 + i, -1)));
    return JSON.stringify([atMid, after].filter(e => Date.parse(e.mergedAt) >= Date.parse(s0) && Date.parse(e.mergedAt) <= Date.parse(u0)));
  };
  const rb = H.readMerged(REPO, since, until, cfg, runB, H.makeBudget(cfg), AUTHORS);
  ok(rb.ok && rb.list.filter(e => e.number === 7001).length === 1 && rb.list.filter(e => e.number === 7002).length === 1, 'second review 1: at a split, a PR merged at the middle and one a millisecond later are each listed once', JSON.stringify(rb.list?.map(e => [e.number, e.mergedAt])));

  // 2: a stuck PR at the front does not stop a later one from being read on the next tick
  const r1 = { ...rules, night: { ...rules.night, history: { ...rules.night.history, max_pr_reads_per_tick: 1 } } };
  const f = api();
  const seen = [];
  const runF = (cmd, argv) => {
    if (cmd === 'gh' && argv[0] === 'pr' && argv[1] === 'view') { seen.push(Number(argv[2])); return argv[2] === '9102' ? JSON.stringify({ ...mergedPr(9102, 5), state: 'MERGED' }) : null; }
    return f.run(cmd, argv);
  };
  H.historyPhase({ rules: r1, run: runF, env: {}, repo: REPO, at: at(0), records: [rec(9101), rec(9102)], openPrs: [9101, 9102], verdict: null, write: true, apply: f.apply });
  const t1 = H.historyPhase({ rules: r1, run: runF, env: {}, repo: REPO, at: at(15), records: [], openPrs: [], verdict: null, write: true, apply: f.apply });
  const t2 = H.historyPhase({ rules: r1, run: runF, env: {}, repo: REPO, at: at(30), records: [], openPrs: [], verdict: null, write: true, apply: f.apply });
  ok(JSON.stringify(seen) === JSON.stringify([9101, 9102]) && t1.summary.events === 0 && t2.summary.by_type?.merged === 1 && JSON.parse(f.get().data.meta).tried?.fate?.[9101] === at(15),
    'second review 2: with one read a tick, the stuck #9101 is read first, then #9102 on the next tick (least recently tried first)', JSON.stringify({ seen, t2: t2.summary.by_type, tried: JSON.parse(f.get().data.meta).tried }));

  // 3: closed against merged at the same instant: merged wins, also when the merged item had earlier events
  const y = rec(9201, { to: '2.0.0', pkg: 'ghcr.io/example/app9202', app: 9202 });
  const x = rec(9202);
  const d0 = plan(withMarker(H.emptyDoc()), { records: [y, x], openPrs: [9201, 9202] }).doc;
  const d1 = plan(d0, { records: [y], openPrs: [9201], at: at(15), scan: scanOf([mergedPr(9202, 10, { to: '2.0.0' })]) });
  ok(types(d1).join() === 'closed:needed>closed,merged:needed>merged_unverified' && d1.events[0].at === d1.events[1].at && d1.terminals.find(t => t.pr === 9202)?.terminal.type === 'merged',
    'second review 3: a PR moved to a version another item already had, then merged: the close and the merge share an instant, and the PR\'s terminal says merged', JSON.stringify({ types: types(d1), t: d1.terminals }));

  // 4: the backfill's comparison is owed until GitHub's count has been read and matches
  const list = [mergedPr(9301, -100), mergedPr(9302, -50)];
  const bf = plan(H.emptyDoc(), { backfilling: true, scan: { ...scanOf(list), github_count: null } });
  ok(bf.doc.meta.backfill && bf.doc.meta.backfill.compare.match === null, 'second review 4: a backfill whose GitHub count was unread completes, its comparison pending (match null)');
  const later1 = plan(bf.doc, { at: at(15), recount: null });
  ok(later1.doc.meta.backfill.compare.match === null && !H.historyError({ write: 'written', backfill: { state: 'done', compare: later1.doc.meta.backfill.compare } }), 'second review 4: still pending while the count stays unread (not an ERROR)');
  const later2 = plan(bf.doc, { at: at(30), recount: 2 });
  ok(later2.doc.meta.backfill.compare.match === true && later2.doc.meta.backfill.compare.github_count === 2 && later2.doc.meta.backfill.compare.compared_at === at(30) && later2.events.length === 0, 'second review 4: a later tick reads the count and makes the comparison (no backfill re-run)');
  const bad = plan(bf.doc, { at: at(30), recount: 3 });
  ok(bad.doc.meta.backfill.compare.match === false && H.historyError({ write: 'not-needed', backfill: { state: 'done', compare: bad.doc.meta.backfill.compare } }), 'second review 4: a mismatch is an ERROR on every tick until it matches');
  ok(plan(bad.doc, { at: at(45), recount: 2 }).doc.meta.backfill.compare.match === true, 'second review 4: and stops when a later count matches');

  // 5: a catch-up disagreement is an ERROR only when the next tick disagrees again
  const base = plan(H.emptyDoc(), { backfilling: true, scan: scanOf(list) }).doc;
  const c1 = plan(base, { at: at(15), scan: { ...scanOf(list, at(-100), at(15)), github_count: 3 } });
  const s1 = { write: 'written', catch_up: { match: c1.compare.match, repeated: c1.catch_up_repeated } };
  ok(c1.compare.match === false && !c1.catch_up_repeated && !H.historyError(s1) && c1.doc.meta.catch_up_mismatch, 'second review 5: a first catch-up disagreement is an info line and a summary field');
  const c2 = plan(c1.doc, { at: at(30), scan: { ...scanOf(list, at(-100), at(30)), github_count: 3 } });
  ok(c2.catch_up_repeated && H.historyError({ write: 'written', catch_up: { match: false, repeated: true } }), 'second review 5: the same disagreement on the next tick is an ERROR');
  ok(!plan(c1.doc, { at: at(30), scan: scanOf(list, at(-100), at(30)) }).doc.meta.catch_up_mismatch, 'second review 5: a matching tick clears it');

  // 6: mirrors in the fair order; a PR with no record is marked mirrored
  const rcd = M.recordConfig(rules);
  const one = { ...cfg, max_mirrors_per_tick: 1 };
  const term = { type: 'merged', at: at(0), state: 'merged_unverified', by: 'renovate[bot]', item: 'i', event: 'e' };
  const bodies = { 9401: [{ id: 1, user: { login: rcd.author.login, type: rcd.author.type }, body: `${rcd.marker}\nbroken` }], 9402: [] };
  const runM = (cmd, argv) => { const m = argv.join(' ').match(/issues\/(\d+)\/comments/); return m ? JSON.stringify([bodies[m[1]] || []]) : null; };
  const owed = [{ pr: 9401, terminal: term, items: [] }, { pr: 9402, terminal: term, items: [] }];
  const m1 = H.terminalRecordItems(owed, [], rcd, at(0), runM, REPO, one, null, {});
  const m2 = H.terminalRecordItems(owed, [], rcd, at(15), runM, REPO, one, null, { 9401: at(0) });
  ok(m1.read.join() === '9401' && m1.skipped.length === 1 && m2.read.join() === '9402', 'second review 6: an unparseable record tried first does not hold the one mirror slot on the next tick', JSON.stringify({ m1: m1.read, m2: m2.read }));
  const ctxDoc = plan(withMarker(H.emptyDoc()), { records: [rec(9403)], openPrs: [9403] }).doc;
  const g = api(); g.objs['upgrade-ledger'] = { metadata: { name: 'upgrade-ledger', resourceVersion: '50' }, data: H.renderData(ctxDoc) };
  const id = itemOf(rec(9403)), evId = ctxDoc.events[0].id;
  const cm = H.commitMirrors({ ctx: { doc: ctxDoc, rv: '50' }, terminals: [{ pr: 9403, terminal: term, items: [[id, evId]] }], result: { no_record: [9403] }, halt: null, at: at(5), env: {}, apply: g.apply });
  ok(cm.written && JSON.parse(g.get().data.items)[id].mirrored === evId, 'second review 6: a PR with no lane record is marked mirrored (it owes nothing more)');
  const ctx2 = H.parseDoc(g.get());
  const cm2 = H.commitMirrors({ ctx: { doc: ctx2.doc, rv: ctx2.rv }, terminals: [{ pr: 9404, terminal: term, items: [] }], result: {}, halt: null, at: at(10), env: {}, read: [9404], apply: g.apply });
  ok(cm2.written && JSON.parse(g.get().data.meta).tried?.mirror?.[9404] === at(10), 'second review 6: a mirror tried and still owed keeps its time in meta.tried.mirror');

  // 7: the mirror halt names the key that holds it
  const w7 = M.writePrRecords({ items: [{ rec: { schema: 'haynes.upgrade-lane/v1', pr: 9501, terminal: term }, comments: [{ id: 5, author: rcd.author.login, author_type: rcd.author.type, body: M.renderRecord({ schema: 'haynes.upgrade-lane/v1', pr: 9501 }, rcd) }], edit_only: true }], cfg: rcd,
    run: (cmd, argv) => JSON.stringify({ id: 5, user: { login: rcd.author.login, type: rcd.author.type }, body: M.renderRecord({ schema: 'haynes.upgrade-lane/v1', pr: 9501 }, rcd) }), env: {}, live: true, haltKey: 'meta.mirror_halt in ConfigMap upgrade-ledger (the terminal mirrors only)',
    write: () => ({ ok: false, exit: 1, http: 403, call: 'gh api --method PATCH x', detail: 'HTTP 403' }) });
  ok(/until a person removes meta\.mirror_halt in ConfigMap upgrade-ledger/.test(w7.halt?.why || '') && !/retry_ledger\.halt/.test(w7.halt?.why || ''), 'second review 7: a mirror denial\'s halt names meta.mirror_halt, not retry_ledger.halt', w7.halt?.why);

  // 8: the marker is read before the history
  const order = [];
  const f8 = api();
  H.historyPhase({ rules, run: (cmd, argv) => { if (cmd === 'kubectl') order.push(argv[argv.indexOf('--field-selector') + 1]); return f8.run(cmd, argv); }, env: {}, repo: REPO, at: at(0), records: [], openPrs: [], verdict: null, write: true, apply: f8.apply });
  ok(order.join() === 'metadata.name=upgrade-ledger-marker,metadata.name=upgrade-ledger', 'second review 8: the marker is read before the history (a first writer writes the history, then the marker)', order.join());

  // 9: no marker without a history
  const f9 = api();
  const only = (m, mgr) => (mgr === H.MANAGER ? { ok: false, conflict: false, detail: 'refused by the API server (Forbidden)', raw: 'x' } : f9.apply(m, mgr));
  const t9 = H.historyPhase({ rules, run: f9.run, env: {}, repo: REPO, at: at(0), records: [rec(9601)], openPrs: [9601], verdict: null, write: true, apply: only });
  ok(t9.summary.write === 'failed' && !f9.objs['upgrade-ledger-marker'] && !f9.writes.includes(H.MARKER_MANAGER), 'second review 9: when only the history write fails, the marker is not written');
  const f9b = api();
  const t9b = H.historyPhase({ rules, run: (cmd, argv) => (cmd === 'gh' ? null : f9b.run(cmd, argv)), env: {}, repo: REPO, at: at(0), records: [], openPrs: [], verdict: null, write: true, apply: f9b.apply });
  ok(t9b.summary.write === 'not-needed' && f9b.writes.length === 0 && !f9b.objs['upgrade-ledger-marker'], 'second review 9: a tick that writes no history (nothing derived, the scan unread) writes no marker either', JSON.stringify({ w: t9b.summary.write, writes: f9b.writes }));

  // 10: a body edited to empty is the title route and never a move; the mapping row agrees with the code
  const e10 = plan(p1.doc, { records: [b, c], openPrs: [102, 103], at: at(15), scan: scanOf([{ ...mergedPr(101, 10), body: '', title: 'chore(deps): update something' }]) });
  ok(types(e10).join() === 'merged:needed>merged_unverified' && e10.events[0].item_id === itemOf(a) && !e10.notes.superseded.length, 'second review 10: a PR whose body was edited to empty merges on the item the lane saw (never a move)', JSON.stringify(types(e10)));
  const row = JSON.parse(readFileSync(join(RES, 'lane-v1-to-item-v1.json'), 'utf8')).fields.find(r => r.lane === 'terminal');
  const src = readFileSync(join(RES, 'upgrade-history.mjs'), 'utf8');
  ok(/type \(merged or closed\)/.test(row.note) && /const TERMINAL = \['merged', 'closed'\];/.test(src), 'second review 10: the terminal mapping row and the code agree: merged or closed');
}

// ── 11. the format round (the reader's points, decided in story 593) ──────────────────
{
  // point 6: the place in the id; a PR whose place changes while it is open (PR 4873 on
  // 2026-11-12: two traefik targets, then one after the other half merged as PR 4876)
  const two = rec(9701, { targets: ['kubernetes/main/apps/network/traefik', 'kubernetes/main/apps/network/traefik-internal'], files: ['kubernetes/main/apps/network/traefik/app/helmrelease.yaml', 'kubernetes/main/apps/network/traefik-internal/app/helmrelease.yaml'] });
  const oneT = rec(9701, { targets: ['kubernetes/main/apps/network/traefik'], files: ['kubernetes/main/apps/network/traefik/app/helmrelease.yaml'] });
  ok(itemOf(two) !== itemOf(oneT) && itemOf(rec(9701, { ...two, head: sha('9') })) === itemOf(two), 'point 6: the same update in other targets is another item; a rebase (same files) keeps it');
  const m0 = plan(withMarker(H.emptyDoc()), { records: [two], openPrs: [9701] });
  const m1 = plan(m0.doc, { records: [oneT], openPrs: [9701], at: at(15) });
  ok(types(m1).join() === 'closed:needed>closed,observed:new>needed' && m1.events[0].item_id === itemOf(two) && m1.events[0].actor.kind === 'renovate' && /the same update in another place/.test(m1.events[0].reason) && m1.events[1].item_id === itemOf(oneT),
    'point 6: a PR whose place changes while open closes the old item (replaced) and observes the new one (PR 4873)', JSON.stringify(types(m1)));
  const m2 = plan(m0.doc, { records: [], openPrs: [], at: at(15), scan: scanOf([{ ...mergedPr(9701, 10, { pkg: two.package }), files: oneT.files.map(path => ({ path })) }]) });
  ok(types(m2).join() === 'closed:needed>closed,merged:new>merged_unverified' && m2.events[1].item_id === itemOf(oneT), 'point 6: and when it merged in its new place before the lane saw it, the merge goes on the new place (the H1 path)');
  // the place is the changed paths: a rules change that remaps the targets (the same files)
  // is the same item, and writes nothing on the next tick (no 'replaced' that never happened)
  const remapped = rec(9701, { ...two, targets: ['kubernetes/main/apps/network/traefik-remapped'] });
  ok(itemOf(remapped) === itemOf(two) && plan(m0.doc, { records: [remapped], openPrs: [9701], at: at(15) }).events.length === 0, 'paths rule: a rules change that remaps the targets changes no id and writes no event');
  // a file list GitHub cut off: the lane (gatherFacts) and the backfill build the same id from
  // the same cut list, and the item and the summary say it was cut
  const hundred = Array.from({ length: 100 }, (_, i) => `kubernetes/main/apps/x/big/app/f${String(i).padStart(3, '0')}.yaml`);
  const laneCut = rec(9702, { files: [...hundred, RF.CUT_FILES], targets: ['kubernetes/main/apps/x/big'] });
  const backCut = { ...mergedPr(9702, 10, { pkg: laneCut.package }), files: hundred.map(path => ({ path })), changedFiles: 120 };
  const backFull = { ...backCut, changedFiles: 100 };
  ok(H.laneItem(backCut, REPO, rules, at(0)).id === itemOf(laneCut) && H.laneItem(backCut, REPO, rules, at(0)).desc.files_cut === true && H.laneItem(backFull, REPO, rules, at(0)).id !== itemOf(laneCut) && !H.laneItem(backFull, REPO, rules, at(0)).desc.files_cut,
    'cut list: 100 of 120 files: the backfill appends the lane\'s marker, gets the lane\'s id, and marks the item files_cut; a complete list of 100 does not');
  // the marker the lane's gatherFacts writes is the format's CUT_FILES
  const view = { number: 9702, headRefOid: sha('1'), headRefName: 'renovate/x', title: 't', author: { login: 'app/renovate' }, isDraft: false, labels: [], files: hundred.map(path => ({ path })), commits: [], statusCheckRollup: [], body: '', changedFiles: 120 };
  const gf = L.gatherFacts(REPO, 9702, (cmd, argv) => (argv[0] === 'pr' ? JSON.stringify(view) : '[[]]'));
  ok(gf.files.length === 101 && gf.files.at(-1) === RF.CUT_FILES, 'cut list: the lane\'s gatherFacts ends a cut list with the format\'s CUT_FILES marker, the same one the backfill adds');
  const pc = plan(H.emptyDoc(), { backfilling: true, scan: scanOf([backCut]) });
  const po = plan(withMarker(H.emptyDoc()), { records: [laneCut], openPrs: [9702] });
  ok(pc.cut_file_items === 1 && po.cut_file_items === 1 && /1 with a file list GitHub cut off/.test(H.historyLine({ write: 'written', events: 1, total: { events: 1, items: 1, title_items: 0, cut_file_items: 1, bytes: 1, cap: 2 } })),
    'cut list: the summary counts the items built on a cut list (backfilled or seen open), and the log line says so');
  // point 6: the memory across places, from the history's own items
  const s = rec(9800, { app: 1 });
  let d = plan(withMarker(H.emptyDoc()), { records: [s], openPrs: [9800], at: at(-60) }).doc;
  const id = itemOf(s);
  const ev = (type, from, to, min, extra) => H.makeEvent({ item_id: id, type, from, to, at: at(min), actor: { kind: 'lane', login: null }, recorded_by: 'lane', attempt: 1, ...extra });
  d = { ...d, events: [...d.events, ev('merge-attempted', 'needed', 'in_progress', -59, { lane: 'A-night', carrier: { repo: REPO, pr: 9800 } }), ev('merged', 'in_progress', 'merged_unverified', -58, { carrier: { repo: REPO, pr: 9800 }, evidence: { merge_commit: sha('5') } }),
    ev('verification-failed', 'merged_unverified', 'failed', -50, { class: 'not-ready', reason: 'x' }), ev('revert-opened', 'failed', 'reverting', -49, { evidence: { revert_pr: 9001 } }), ev('revert-merged', 'reverting', 'reverted_unverified', -40, { evidence: { revert_commit: sha('6') } }), ev('recovery-verified', 'reverted_unverified', 'reverted', -30, {})] };
  const elsewhere = rec(9801, { pkg: s.package, app: 2 });
  ok(itemOf(elsewhere) !== id && RF.rememberedReverted(H.historyItems(d), s.package, s.to).map(x => `${x.item.id}:${x.why}`).join() === `${id}:reverted` && RF.rememberedReverted(H.historyItems(d), s.package, '9.9.9').length === 0,
    'point 6: the history\'s items answer rememberedReverted: the version reverted in app1 is found when asked from app2 (another item)');
  // point 5: free text shaped like a secret is replaced before it is stored, and named
  const fake = ['gh', 'p_', 'A'.repeat(36)].join('');
  const x = rec(9901);
  const xb = plan(withMarker(H.emptyDoc()), { records: [x], openPrs: [9901] });
  const live = { pr: 9901, head: x.head, class: 'cluster-change', chosen: true, mode: 'live', verdict: 'merge-failed', pr_refusals: [], lane_refusals: [], merge_call: `gh pr merge 9901 failed: token ${fake}` };
  const xr = plan(xb.doc, { records: [{ ...x, class: 'immediate-cluster-change', reason: 'reached upgrade-svc.default.svc.cluster.local' }], openPrs: [9901], at: at(15), verdict: live });
  const stored = H.renderData(xr.doc).events;
  ok(!stored.includes(fake) && !stored.includes('svc.cluster.local') && stored.includes(H.REDACTED) && xr.notes.redacted.some(r => r.field === 'evidence.merge_call' && r.shape === 'a GitHub token') && xr.notes.redacted.some(r => r.field === 'reason' && r.shape === 'an in-cluster name'),
    'point 5: a token in a merge call and an in-cluster name in a reason are replaced by the fixed placeholder before they are stored, and named by field', JSON.stringify(xr.notes.redacted));
  ok(H.historyError({ write: 'written', redacted: xr.notes.redacted }) && /REDACTED .*evidence\.merge_call of .* \(shaped like a GitHub token\)/.test(H.historyLine({ write: 'written', events: 1, redacted: xr.notes.redacted })) && !H.historyLine({ write: 'written', events: 1, redacted: xr.notes.redacted }).includes(fake), 'point 5: the tick logs an ERROR naming the field, never the text');
  // point 3: a merge step's long refusals are cut to the bounds with a visible mark, not refused
  const many = { ...live, verdict: 'refused', merge_call: 'not made', pr_refusals: Array.from({ length: 130 }, (_, i) => `refusal ${i} ${'r'.repeat(1100)}`) };
  const xc = plan(xb.doc, { records: [x], openPrs: [9901], at: at(30), verdict: many });
  const refused = xc.events.find(e => e.type === 'merge-refused');
  ok(refused && refused.evidence.pr_refusals.length === 100 && refused.evidence.pr_refusals[99] === '… (+31 more)' && refused.evidence.pr_refusals[0].length === 1000 && refused.reason.length <= 1000 && RF.checkEvent(refused).length === 0 && xc.notes.cut.length > 0,
    'point 3: a list of 130 long refusals is stored as 100, each cut to 1000 characters with a mark, and the cut is named');
  // point 3: the attempt count survives rotation, so numbering carries on after attempts were dropped
  const sk = H.skeleton('renovate-pr:' + 'c'.repeat(24), { state: 'needed', at: at(0), attempts: 25, by: 'lane', result: 'merge-refused' });
  ok(RF.attemptCount(sk) === 25 && sk.attempts.length === 1 && sk.attempts_dropped === 24, 'point 3: an item\'s base keeps its attempt count (25) while holding one attempt, so the next is 26');
}

// ── 12. the closing round (the third review of the format round) ────────────────────────
{
  // M: the memory through the history: a revert by a person ends in reverted_unverified, and
  // a version merged again after its revert keeps ever_reverted
  const s = rec(9850, { app: 7 }), sid = itemOf(s);
  const list = [mergedPr(9850, -300, { pkg: s.package, app: 7 }), { number: 9851, title: `Revert "${mergedPr(9850, 0, { pkg: s.package }).title}"`, author: { login: 'thaynes43' }, mergedAt: at(-200), mergedBy: { login: 'thaynes43' }, labels: [], mergeCommit: { oid: sha('8') } }];
  const pr = plan(H.emptyDoc(), { backfilling: true, scan: scanOf(list), reverts: new Map([[9851, { targets: [9850], titles: new Map([[9850, list[0].title]]) }]]) });
  const hit1 = RF.rememberedReverted(H.historyItems(pr.doc), s.package, s.to);
  ok(stateOf(pr.doc, sid) === 'reverted_unverified' && hit1.map(x => x.why).join() === 'reverted_unverified', 'M: a version reverted by a person (reverted_unverified, where every revert the history records today stays) is remembered', JSON.stringify(hit1.map(x => x.why)));
  // the same version merged again: the format's new edge needs reverted, so build it from a full revert
  const full = { ...pr.doc, events: [...pr.doc.events, H.makeEvent({ item_id: sid, type: 'recovery-verified', from: 'reverted_unverified', to: 'reverted', at: at(-150), actor: { kind: 'hand', login: null }, recorded_by: 'lane', attempt: 1 })] };
  const back = plan(full, { scan: scanOf([mergedPr(9852, -100, { pkg: s.package, app: 7 })], at(-200), at(0)) });
  const hit2 = RF.rememberedReverted(H.historyItems(back.doc), s.package, s.to);
  ok(stateOf(back.doc, sid) === 'merged_unverified' && H.historyItems(back.doc).find(x => x.id === sid)?.ever_reverted === true && hit2.map(x => x.why).join() === 'ever-reverted', 'M: a version merged again after its revert is remembered (historyItems passes ever_reverted)', JSON.stringify(hit2.map(x => x.why)));
  ok(RF.rememberedReverted(H.historyItems(p1.doc), a.package, a.to).length === 0, 'M: a version never reverted returns nothing');

  // L1: a package's own version shaped like a private address is not an address
  const pip = rec(9860, { pkg: 'nvidia-curand-cu12', packages: [{ name: 'nvidia-curand-cu12', update: 'minor', from: '==10.3.2.106', to: '==10.3.10.19' }], from: '==10.3.2.106', to: '==10.3.10.19', class: 'major', lane: 'LANE-B-OWNER', reason: 'major: nvidia-curand-cu12 ==10.3.2.106 -> ==10.3.10.19' });
  const pl = plan(withMarker(H.emptyDoc()), { records: [pip], openPrs: [9860] });
  ok(pl.events[0]?.reason === pip.reason && pl.notes.redacted.length === 0, 'L1: a reason that names the item\'s own version 10.3.2.106 is stored as written (not an address)', JSON.stringify(pl.notes.redacted));
  const other = rec(9861, { reason: 'reached 10.3.2.106 during the check' });
  const po = plan(withMarker(H.emptyDoc()), { records: [other], openPrs: [9861] });
  ok(po.events[0]?.reason === H.REDACTED && po.notes.redacted.some(x => x.field === 'reason' && x.shape === 'a private network address'), 'L1: the same text as free text, not one of the item\'s versions, is still caught');
  ok(M.secretShape('reached 10.0.0.5', M.versionsOf({ from: '10', to: '11' })) === 'a private network address', 'L1: a short version (10) cannot hide a real address in the same text');
  const ex1 = M.versionsOf({ packages: [{ name: 'p', from: '==10.3.2.1', to: '==10.3.10.19' }] });
  ok(M.secretShape('reached 10.3.2.106', ex1) === 'a private network address' && M.secretShape('hold ==10.3.2.1 to ==10.3.10.19', ex1) === null, 'L1 (advisory review of 82b4e18c): an exempt 10.3.2.1 masks only where it stands alone, so a different address that starts with it (10.3.2.106) is still caught');
  const rcd = M.recordConfig(rules);
  const pub = M.projectRecord({ ...pip, reason: pip.reason }, rcd);
  ok(M.publishProblems(pub, M.renderRecord(pub, rcd), rcd, M.versionsOf(pip)).length === 0 && M.publishProblems(pub, M.renderRecord(pub, rcd), rcd, []).some(x => /private network address/.test(x)), 'L1: the PR record\'s publish check exempts the record\'s own versions, and only them');
  const w1 = M.writePrRecords({ items: [{ rec: { ...pip, schema: 'haynes.upgrade-lane/v1' }, comments: [] }], cfg: rcd, run: () => null, env: {}, live: false });
  ok(w1.would_create.includes(9860) && !w1.refused.length, 'L1: and the record writer passes them (PR 4757\'s case: no refusal)', JSON.stringify(w1.refused));

  // L2: a lagging count on the backfill tick; the missing merge recorded by a later catch-up;
  // the recount then matches and the ERROR stops
  const l2 = [mergedPr(9871, -600), mergedPr(9872, -500)];
  const b0 = plan(H.emptyDoc(), { backfilling: true, scan: { ...scanOf(l2), github_count: 3 } });
  ok(b0.doc.meta.backfill.compare.match === false, 'L2: the backfill tick: GitHub counts 3, the list holds 2 (its index lagged): a mismatch');
  const r0 = plan(b0.doc, { at: at(15), recount: 3 });
  ok(r0.doc.meta.backfill.compare.match === false && H.historyError({ write: 'written', backfill: { state: 'done', compare: r0.doc.meta.backfill.compare } }), 'L2: still a mismatch (an ERROR) while the history holds 2');
  const c1 = plan(r0.doc, { at: at(30), scan: scanOf([...l2, mergedPr(9873, -400)], at(-30 * 1440), at(30)) });
  const r1 = plan(c1.doc, { at: at(45), recount: 3 });
  ok(c1.events.some(e => e.carrier?.pr === 9873) && r1.doc.meta.backfill.compare.match === true && r1.doc.meta.backfill.compare.history_count === 3 && !H.historyError({ write: 'written', backfill: { state: 'done', compare: r1.doc.meta.backfill.compare } }), 'L2: a catch-up records the missing merge; the recount counts what the history holds now, matches, and the ERROR stops', JSON.stringify(r1.doc.meta.backfill.compare));

  // L3: tests that fail for the mutations that survived
  const sk = H.skeleton('renovate-pr:' + 'd'.repeat(24), { state: 'merged_unverified', at: at(0), attempts: 2, by: 'renovate', result: 'merged', reverted: true });
  ok(sk.ever_reverted === true && !H.forgettable(sk), 'L3: an item\'s base keeps ever_reverted, so a re-merged version is never forgotten');
  const fake = ['gh', 'p_', 'B'.repeat(36)].join('');
  const x = rec(9881);
  const xb = plan(withMarker(H.emptyDoc()), { records: [x], openPrs: [9881] });
  const lists = plan(xb.doc, { records: [x], openPrs: [9881], at: at(15), verdict: { pr: 9881, head: x.head, class: 'cluster-change', chosen: true, mode: 'live', verdict: 'refused', pr_refusals: [`token ${fake} in the way`], lane_refusals: [], merge_call: 'not made' } });
  const refused = lists.events.find(e => e.type === 'merge-refused');
  ok(refused?.evidence.pr_refusals[0] === H.REDACTED && lists.notes.redacted.some(r => r.field === 'evidence.pr_refusals[0]'), 'L3: a text list (pr_refusals) is redacted entry by entry');
  const cleaned = H.cleanEvent({ ...refused, evidence: { ...refused.evidence, pr_refusals: [], lane_refusals: [`x ${fake}`], checks: [`y ${fake}`] } }, { redacted: [], cut: [] });
  ok(cleaned.evidence.lane_refusals[0] === H.REDACTED && cleaned.evidence.checks[0] === H.REDACTED, 'L3: lane_refusals and checks are redacted too');
  const named = rec(9882, { pkg: 'https://user:secret@example.com/repo' });
  const pn = plan(withMarker(H.emptyDoc()), { records: [named], openPrs: [9882] });
  ok(pn.doc.items[itemOf(named)]?.name === H.REDACTED && pn.notes.redacted.some(r => r.field === 'items.name'), 'L3: a stored item name shaped like a URL with credentials is redacted');
  let tnow = Date.parse(at(0)) + 400e3;
  const fb = api(); let reads = 0;
  const runB = (cmd, argv) => { if (cmd === 'gh') reads++; return fb.run(cmd, argv); };
  H.historyPhase({ rules, run: runB, env: {}, repo: REPO, at: at(0), records: [], openPrs: [], verdict: null, write: false, apply: fb.apply, clock: () => tnow, startedAt: Date.parse(at(0)) });
  ok(reads === 0, 'L3: the read budget runs from the tick\'s start (startedAt): a phase that begins 400s into the tick reads nothing', `${reads} reads`);
  const night = readFileSync(join(RES, 'run-night.mjs'), 'utf8');
  ok(/H\.historyPhase\(\{[^}]*clock, startedAt: now\b[^}]*\}\)/.test(night), 'L3: run-night.mjs passes the tick\'s start to the history phase');

  // L6: evidence.url and actor.login pass the shape check too
  const u = H.cleanEvent({ ...refused, actor: { kind: 'lane', login: fake }, evidence: { ...refused.evidence, url: 'https://user:secret@example.com/x' } }, { redacted: [], cut: [] });
  ok(u.actor.login === H.REDACTED && u.evidence.url === H.REDACTED_URL && RF.checkEvent(u).length === 0, 'L6: evidence.url and actor.login are checked like the other free text, and the event stays valid (a URL-shaped placeholder for the url)', RF.checkEvent(u)[0]);
}

// OP1236: the ordinary merge budget and prior debt come from durable replay,
// including compacted items. No lock or last tick summary supplies this proof.
{
  const x = rec(6101), other = rec(6102);
  const base = withMarker(H.emptyDoc());
  base.meta.backfill.compare = { match: true };
  const ready = plan(base, { records: [x, other], openPrs: [x.pr, other.pr], at: at(-5) }).doc;
  const snap = doc => ({ history: H.replay(doc), saved: { doc, rv: '500' }, marker: { backfilled_at: at(-1440) } });
  const time = t => Date.parse(at(t));
  const check = (doc, t = 0) => H.pilotHistoryRefusal(snap(doc), time(t), rules);
  const proof = { ks: 'fixture/leaf', workload: { ns: 'fixture', name: 'leaf', uid: 'fixture-uid' },
    app: { name: 'leaf', key: 'internal_leaf', sample_at: time(-1) },
    image: { repo: x.package, from: { tag: x.from, digest: `sha256:${'b'.repeat(64)}` }, to: { tag: x.to, digest: `sha256:${'c'.repeat(64)}` } } };
  let manifest;
  const stored = H.reservePilot({ snapshot: snap(ready), rec: x, proof, repo: REPO, now: time(0), rules,
    apply: m => { manifest = m; return { ok: true }; } });
  const reserved = H.parseDoc(manifest).doc;
  ok(stored.slot?.head === x.head && manifest.metadata.resourceVersion === '500' &&
    reserved.items[itemOf(x)].pilot.app.key === 'internal_leaf', 'OP1236 reserves the exact PR, SHA and witness at the durable ledger version');
  ok(H.pilotHistoryRefusal(snap(reserved), time(1), rules, stored.slot) === null &&
    /exact pilot reservation changed/.test(H.pilotHistoryRefusal(snap(reserved), time(1), rules, { ...stored.slot, at: at(-1) })) &&
    /exact pilot reservation changed/.test(H.pilotHistoryRefusal(snap(reserved), time(8), rules, stored.slot)),
  'OP1245 the final preflight can use only its exact and unexpired reservation');
  ok(/no proved outcome/.test(check(reserved, 1440)), 'a killed or ambiguous attempt blocks a different choice even on the next night');
  ok(H.pilotOutcome(stored.slot, null, REPO, rules, () => JSON.stringify({ number: x.pr, head: { sha: x.head }, state: 'open' }), time(1)) === null,
    'OPEN alone cannot resolve an unknown merge reply');
  const deadline = Date.parse(stored.slot.deadline);
  const unmerged = { number: x.pr, node_id: 'PR_fixture_6101', state: 'open', merged: false, merged_at: null,
    head: { sha: x.head, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } };
  const idle = { id: unmerged.node_id, number: x.pr, headRefOid: x.head, baseRefName: 'main', state: 'OPEN', merged: false, mergedAt: null,
    repository: { nameWithOwner: REPO }, headRepository: { nameWithOwner: REPO },
    autoMergeRequest: null, isInMergeQueue: false, mergeQueueEntry: null };
  const queueResponse = node => ({ data: { node } });
  const ending = (pull, response, now = deadline + 1, verdict = null, budget = () => true) => {
    const run = (cmd, argv) => {
      if (cmd === 'gh' && argv[0] === 'api' && argv[1] === `repos/${REPO}/pulls/${x.pr}`) return JSON.stringify(pull);
      if (cmd === 'gh' && argv[0] === 'api' && argv[1] === 'graphql' && argv.at(-1) === `id=${unmerged.node_id}`) {
        if (!L.isReadOnlyCommand(cmd, argv)) throw new Error('query is not allowed');
        return JSON.stringify(response);
      }
      throw new Error('unexpected read');
    };
    return H.pilotOutcome(stored.slot, verdict, REPO, rules, run, now, budget);
  };
  const release = ending(unmerged, queueResponse(idle));
  ok(release?.state === 'no-merge', 'OP1245 exact open PR proves nonmerge after the deadline');
  ok(ending({ ...unmerged, merge_commit_sha: sha('f') }, queueResponse(idle))?.state === 'no-merge',
    'OP1245 REST test merge commit is compatible with affirmative nonmerge');
  ok(ending({ ...unmerged, state: 'closed' }, queueResponse({ ...idle, state: 'CLOSED' }))?.state === 'no-merge',
    'OP1245 exact closed unmerged PR can release a reservation after expiry');
  const denial = { pr: x.pr, head: x.head, reservation: stored.slot.at, verdict: 'merge-failed', merge_denied: true };
  const unknown = { ...denial, verdict: 'merge-unknown', merge_denied: false };
  for (const now of [deadline - 1, deadline]) {
    for (const verdict of [null, denial, unknown]) {
      ok(ending(unmerged, queueResponse(idle), now, verdict) === null,
        `OP1245 ${verdict?.verdict ?? 'missing verdict'} stays held at deadline offset ${now - deadline}`);
    }
  }
  for (const [label, pull] of [
    ['missing PR', null],
    ['wrong PR number', { ...unmerged, number: other.pr }],
    ['wrong head', { ...unmerged, head: { ...unmerged.head, sha: other.head } }],
    ['wrong head repository', { ...unmerged, head: { ...unmerged.head, repo: { full_name: 'elsewhere/project' } } }],
    ['wrong base branch', { ...unmerged, base: { ...unmerged.base, ref: 'other' } }],
    ['wrong base repository', { ...unmerged, base: { ...unmerged.base, repo: { full_name: 'elsewhere/project' } } }],
    ['missing node ID', { ...unmerged, node_id: undefined }],
    ['unknown state', { ...unmerged, state: 'unknown' }],
    ['missing merged flag', { ...unmerged, merged: undefined }],
    ['string merged flag', { ...unmerged, merged: 'false' }],
    ['missing merged timestamp', { ...unmerged, merged_at: undefined }],
    ['contradictory merged timestamp', { ...unmerged, merged_at: at(1) }],
    ['ambiguous merge', { ...unmerged, merged: true, state: 'closed' }],
    ['REST auto-merge enabled', { ...unmerged, auto_merge: {} }],
  ]) {
    ok(ending(pull, queueResponse(idle)) === null, `OP1245 ${label} holds the expired reservation`);
  }
  for (const [label, response] of [
    ['denied or missing queue read', null],
    ['partial GraphQL result', { ...queueResponse(idle), errors: [{ message: 'forbidden' }] }],
    ['wrong GraphQL node', queueResponse({ ...idle, id: 'PR_other' })],
    ['wrong GraphQL PR number', queueResponse({ ...idle, number: other.pr })],
    ['wrong GraphQL base repository', queueResponse({ ...idle, repository: { nameWithOwner: 'elsewhere/project' } })],
    ['GraphQL changed base', queueResponse({ ...idle, baseRefName: 'other' })],
    ['GraphQL moved head', queueResponse({ ...idle, headRefOid: other.head })],
    ['conflicting state', queueResponse({ ...idle, state: 'CLOSED' })],
    ['a merge between reads', queueResponse({ ...idle, state: 'MERGED', merged: true, mergedAt: at(8) })],
    ['GraphQL auto-merge enabled', queueResponse({ ...idle, autoMergeRequest: { enabledAt: at(0) } })],
    ['missing auto-merge field', queueResponse({ ...idle, autoMergeRequest: undefined })],
    ['pending queue entry', queueResponse({ ...idle, mergeQueueEntry: { id: 'queue-fixture' } })],
    ['queued PR without visible entry', queueResponse({ ...idle, isInMergeQueue: true })],
    ['unreadable queue membership', queueResponse({ ...idle, isInMergeQueue: undefined })],
    ['missing queue entry field', queueResponse({ ...idle, mergeQueueEntry: undefined })],
  ]) {
    ok(ending(unmerged, response) === null, `OP1245 ${label} holds the expired reservation`);
  }
  ok(ending(unmerged, queueResponse(idle), deadline + 1, null, () => false) === null,
    'OP1245 exhausted read budget leaves the reservation held');
  const abandoned = plan(reserved, { at: at(8), pilotResult: release }).doc;
  ok(abandoned.meta.pilot.state === 'no-merge' && abandoned.meta.pilot.at === stored.slot.at &&
    /already used/.test(check(abandoned, 20)) && check(abandoned, 1440) === null,
    'OP1245 affirmative nonmerge still spends the reserved night and permits an ordinary attempt next night');
  const conflicting = plan(reserved, { at: at(8), pilotResult: release, scan: scanOf([mergedPr(x.pr, 7)]) }).doc;
  ok(conflicting.meta.pilot.state === 'reserved' && stateOf(conflicting, itemOf(x)) === 'needed',
    'OP1245 a conflicting merge from catch-up keeps the slot and leaves the item untouched');
  const main = sha('f'), parent = sha('e'), before = sha('d'), after = sha('c');
  const tree = t => ({ sha: t, truncated: false, tree: [{ path: x.files[0], type: 'blob', mode: '100644', sha: t }] });
  const merged = { ...unmerged, state: 'closed', merged: true,
    merged_at: at(5), merge_commit_sha: main, merged_by: { login: 'haynes-ops-bot[bot]' } };
  const api = {
    [`pulls/${x.pr}`]: merged,
    [`compare/${main}...main?per_page=1`]: { status: 'identical', behind_by: 0, base_commit: { sha: main } },
    [`git/commits/${main}`]: { sha: main, tree: { sha: after }, parents: [{ sha: parent }] },
    [`git/commits/${parent}`]: { sha: parent, tree: { sha: before }, parents: [{ sha: sha('a') }] },
    [`git/trees/${before}?recursive=1`]: tree(before),
    [`git/trees/${after}?recursive=1`]: tree(after),
  };
  const run = (cmd, argv) => {
    if (cmd !== 'gh' || argv[0] !== 'api') throw new Error('unexpected read');
    return JSON.stringify(api[argv[1].slice(`repos/${REPO}/`.length)] ?? null);
  };
  const result = H.pilotOutcome(stored.slot, null, REPO, rules, run, time(6));
  ok(result?.state === 'merged' && result.at === at(5), 'an exact merge late in the bounded preflight and call interval can be recovered after a lost reply');
  merged.merged_at = at(8);
  ok(H.pilotOutcome(stored.slot, null, REPO, rules, run, time(9)) === null, 'a merge after the reserved deadline is not attributed to the lane');
  merged.merged_at = at(5);
  api[`git/trees/${after}?recursive=1`].tree[0].path = 'unrelated';
  ok(H.pilotOutcome(stored.slot, null, REPO, rules, run, time(6)) === null, 'a squash that changes anything outside the reserved file is not attributed to the lane');
  const shadow = plan(reserved, { at: at(2), scan: scanOf([mergedPr(x.pr, 1, { headRefOid: x.head })]) });
  ok(stateOf(shadow.doc, itemOf(x)) === 'needed' && shadow.doc.meta.pilot.state === 'reserved',
    'ordinary catch-up cannot attribute a reserved PR to Renovate or the shepherd');

  const landed = plan(reserved, { at: at(6), pilotResult: result }).doc;
  const verify = H.makeEvent({ item_id: itemOf(x), type: 'verified', from: 'merged_unverified', to: 'done', at: at(15),
    actor: { kind: 'lane' }, recorded_by: 'lane', attempt: 1, carrier: { repo: REPO, pr: x.pr }, evidence: { merge_commit: sha('f') } });
  const complete = plan(landed, { at: at(15), verifyEvents: [verify] }).doc;
  ok(stateOf(landed, itemOf(x)) === 'merged_unverified' && /still needs verification/.test(check(landed, 1440)),
    'a proved crash recovery records lane verification debt and the debt blocks the next night');
  ok(stateOf(complete, itemOf(x)) === 'done' && /already used/.test(check(complete, 20)) && check(complete, 1440) === null,
    'a verified merge spends the current night and releases the next night');
  const legacy = structuredClone(complete); delete legacy.meta.pilot; delete legacy.items[itemOf(x)].pilot;
  ok(/lane merge already occurred/.test(check(legacy, 20)), 'a verified lane merge also spends the night without a pilot slot');
  const compact = structuredClone(legacy);
  compact.items[itemOf(x)].base = H.baseOf(H.replay(legacy).items.get(itemOf(x)));
  compact.events = compact.events.filter(e => e.item_id !== itemOf(x));
  ok(/lane merge already occurred/.test(check(compact, 20)), 'a compacted merge anchor also spends the night after every event rotates out');
  const uncertain = structuredClone(compact);
  uncertain.items[itemOf(x)].base = { state: 'merge_unknown', at: at(-15), by: 'lane', attempts: 1, pr: x.pr };
  ok(/earlier lane attempt cannot be proved/.test(check(uncertain, 1440)), 'an old unknown lane outcome holds the next night without a merge SHA');
  const failed = structuredClone(compact);
  failed.items[itemOf(x)].base.state = 'escalated';
  failed.items[itemOf(x)].base.rollback.recovery = 'failed';
  ok(/needs verification or recovery/.test(check(failed, 1440)), 'an escalated, unrecovered upgrade continues to hold the next night');
  const withAbandonment = { ...failed, meta: { ...failed.meta, pilot: abandoned.meta.pilot },
    items: { ...failed.items, [itemOf(x)]: { ...failed.items[itemOf(x)], pilot: reserved.items[itemOf(x)].pilot } } };
  ok(/needs verification or recovery/.test(check(withAbandonment, 1440)),
    'OP1245 terminal nonmerge status cannot remove a durable unverified merge or failed recovery');
  const withOwnSlot = { ...withAbandonment, meta: { ...withAbandonment.meta, pilot: stored.slot } };
  ok(/lane merge already occurred/.test(H.pilotHistoryRefusal(snap(withOwnSlot), time(6), rules, stored.slot)),
    'OP1245 checking the current reservation still enforces independent lane merge debt');
  failed.items[itemOf(x)].base.state = 'reverted';
  failed.items[itemOf(x)].base.rollback.recovery = 'verified';
  ok(check(failed, 1440) === null, 'verified rollback recovery leaves a later night eligible');
  ok(/history is unreadable/.test(H.pilotHistoryRefusal({ ...snap(ready), marker: {} }, time(0), rules)),
    'an unreadable history marker does not give a new night a slot');
  const badSlot = structuredClone(reserved); badSlot.meta.pilot.head = 'short';
  ok(/unreadable pilot reservation/.test(check(badSlot)), 'an unparseable slot cannot authorize a new upgrade');
}

// ── OP1575: room for the pilot's reservation in a history at its limit ────────────────────
// Rotation stops as soon as the data is under max_bytes, so next to nothing is free after it.
// The reservation of a live merge comes before the tick's rotation, and needs its own room.
{
  const { max_bytes: max } = cfg, reserve = cfg.reserve_bytes ?? 0; // absent: a history with no room
  const bytes = doc => H.sizeOf(H.historyManifest(doc, '1'));
  const day = 1440, old = -60 * day, time = Date.parse(at(0));
  const x = rec(6201), back = rec(6202), bid = itemOf(back), xid = itemOf(x);
  const base = withMarker(H.emptyDoc());
  base.meta.backfill.compare = { match: true };
  let ready = plan(base, { records: [x, back], openPrs: [x.pr, back.pr], at: at(old) }).doc;
  // the oldest evidence in it: a lane merge that was rolled back, with its recovery proved
  const ev = (type, from, to, min, evidence, extra = {}) => H.makeEvent({ item_id: bid, type, from, to, at: at(old + min), actor: { kind: 'lane' }, recorded_by: 'lane', attempt: 1, carrier: { repo: REPO, pr: back.pr }, evidence, ...extra });
  ready = { ...ready, events: [...ready.events, ev('merge-attempted', 'needed', 'in_progress', 1, {}, { lane: 'A-night' }), ev('merged', 'in_progress', 'merged_unverified', 2, { merge_commit: sha('5') }),
    ev('verification-failed', 'merged_unverified', 'failed', 30, {}, { class: 'not-ready', reason: 'x' }), ev('revert-opened', 'failed', 'reverting', 31, { revert_pr: 9001 }),
    ev('revert-merged', 'reverting', 'reverted_unverified', 40, { revert_pr: 9001, revert_commit: sha('6') }), ev('recovery-verified', 'reverted_unverified', 'reverted', 60, {})] };
  const proofFor = r => ({ ks: 'fixture/leaf', workload: { ns: 'fixture', name: 'leaf', uid: 'fixture-uid' }, chartSource: { uid: 'fixture-chart', generation: 1, revision: `5.4.0@sha256:${'d'.repeat(64)}` },
    app: { name: 'leaf', key: 'internal_leaf', sample_at: time - 60e3 },
    image: { repo: r.package, from: { tag: r.from, digest: `sha256:${'b'.repeat(64)}` }, to: { tag: r.to, digest: `sha256:${'c'.repeat(64)}` } } });
  const reserveIn = (doc, r = x, proof = proofFor(r), rls = rules) => {
    let manifest = null;
    const got = H.reservePilot({ snapshot: { history: H.replay(doc), saved: { doc, rv: '500' }, marker: { backfilled_at: at(old) } }, rec: r, proof, repo: REPO, now: time, rules: rls, apply: m => { manifest = m; return { ok: true }; } });
    return { got, doc: manifest && H.parseDoc(manifest).doc };
  };
  const since = at(old + 2 * 60);
  const full = fillHistory(H, ready, max, since);
  ok(bytes(full) === max && H.rotate(full, max).dropped === 0, 'OP1575: the fixture is a history at its limit to the byte, which rotation leaves alone');
  const r1 = reserveIn(full), used = r1.doc ? bytes(r1.doc) - max : null;
  ok(r1.got.slot?.state === 'reserved' && used > 0 && used <= reserve, 'OP1575: a history at its limit has room for a reservation', JSON.stringify({ why: r1.got.why, used }));
  const noRoom = fillHistory(H, ready, max + reserve - 200, since), r2 = reserveIn(noRoom);
  ok(/the pilot proof cannot be recorded in history/.test(r2.got.why || '') && r2.doc === null, 'OP1575: a history with no room left in the reserve either refuses the reservation, and nothing is written', JSON.stringify(r2.got));

  // what the rotation after the reservation may take: old events, never the evidence
  if (r1.doc) {
    const after = o => plan(r1.doc, { at: at(6), ...o });
    const landed = after({ pilotResult: { state: 'merged', sha: sha('f'), at: at(5) } });
    const kept = landed.doc?.items[bid]?.base;
    ok(landed.ok && landed.bytes <= max && landed.rotation.dropped > 0 && landed.rotation.dropped < 20, 'OP1575: the rotation after it brings the data back under max_bytes, for a few of the oldest events', JSON.stringify({ why: landed.why, bytes: landed.bytes, dropped: landed.rotation?.dropped }));
    ok(landed.doc?.meta.pilot.state === 'merged' && JSON.stringify(landed.doc.items[xid].pilot) === JSON.stringify(r1.doc.items[xid].pilot) && stateOf(landed.doc, xid) === 'merged_unverified' && H.replay(landed.doc).items.get(xid).item.rollback?.sha === sha('f'),
      'OP1575: the pilot slot, its proof and the merge it owes a verdict for are all kept');
    ok(!landed.doc?.events.some(e => e.item_id === bid && e.type === 'observed') && kept?.state && stateOf(landed.doc, bid) === 'reverted' && H.replay(landed.doc).items.get(bid).item.ever_reverted === true && H.replay(landed.doc).items.get(bid).item.rollback?.recovery === 'verified',
      'OP1575: the rolled-back version and its proved recovery are remembered though their oldest events went', JSON.stringify(kept));
    const bad = H.makeEvent({ item_id: xid, type: 'verification-failed', from: 'merged_unverified', to: 'failed', at: at(15), actor: { kind: 'lane' }, recorded_by: 'lane', attempt: 1, class: 'not-ready', reason: 'y'.repeat(1000), carrier: { repo: REPO, pr: x.pr }, evidence: { merge_commit: sha('f'), checks: Array.from({ length: 15 }, (_, i) => `fact ${i}: ${'z'.repeat(150)}`) } });
    const failed = plan(landed.doc, { at: at(15), verifyEvents: [bad] });
    ok(failed.ok && failed.bytes <= max && stateOf(failed.doc, xid) === 'failed' && H.replay(failed.doc).items.get(xid).item.rollback?.owed_at === at(15), 'OP1575: a failed verdict with long evidence is still recorded in the full history, and the rollback is owed', failed.why);
    // the same limit in rotation as before: what it keeps does not depend on the reserve
    const wide = { ...cfg, reserve_bytes: 8192 };
    ok(JSON.stringify(H.renderData(after({ cfg: wide }).doc)) === JSON.stringify(H.renderData(after({}).doc)), 'OP1575: what rotation keeps does not depend on reserve_bytes');
  }

  // the largest reservation the rules let through: Kubernetes, image and file names at their limits
  const s = n => 'a'.repeat(n), pin = c => ({ tag: `1.${'9'.repeat(124)}.0`, digest: `sha256:${c.repeat(64)}` });
  const long = rec(99999999, { head: sha('9'), pkg: 'ghcr.io/example/long', files: [`kubernetes/main/apps/${s(255)}/${s(255)}/app/helmrelease.yaml`] });
  const longReady = plan(ready, { records: [long], openPrs: [long.pr], at: at(old + 100) }).doc;
  const most = { ks: `${s(63)}/${s(253)}`, workload: { ns: s(63), name: s(253), uid: s(36) }, chartSource: { uid: s(36), generation: Number.MAX_SAFE_INTEGER, revision: `${s(128)}@sha256:${'d'.repeat(64)}` },
    app: { name: s(253), key: `external_${s(253)}`, sample_at: time - 60e3 }, image: { repo: s(255), from: pin('b'), to: pin('c') } };
  const r3 = reserveIn(longReady, long, most), largest = r3.doc ? bytes(r3.doc) - bytes(longReady) : null;
  ok(largest > 3000 && largest < 4096, 'OP1575: the largest reservation takes under 4,096 bytes, half of the smallest reserve the config accepts', JSON.stringify({ largest, why: r3.got.why }));
  const r4 = reserveIn(fillHistory(H, longReady, max, since), long, most);
  ok(r4.got.slot?.state === 'reserved', 'OP1575: and fits in a history at its limit', r4.got.why);
  if (r1.doc) console.log(`OP1575: a reservation takes ${used} bytes here, the largest ${largest}; the reserve is ${reserve}`);

  // an invalid reserve fails closed, like every other setting of night.history
  const withHistory = h => ({ ...rules, night: { ...rules.night, history: { ...rules.night.history, ...h } } });
  ok(H.historyConfig(withHistory({ reserve_bytes: 8192 })).ok && H.historyConfig(withHistory({ reserve_bytes: 131072 })).ok && H.historyConfig(withHistory({ max_bytes: 884736, reserve_bytes: 32768 })).ok, 'OP1575: a reserve of 8192 to 131072 bytes is valid while the sum stays within 917504');
  for (const [name, h] of [['missing', { reserve_bytes: undefined }], ['zero', { reserve_bytes: 0 }], ['too small', { reserve_bytes: 8191 }], ['too large', { reserve_bytes: 131073 }], ['negative', { reserve_bytes: -32768 }], ['a string', { reserve_bytes: '32768' }],
    ['a fraction', { reserve_bytes: 32768.5 }], ['null', { reserve_bytes: null }], ['over the hard limit with max_bytes', { max_bytes: 884737, reserve_bytes: 32768 }]]) {
    const rls = withHistory(h), c = H.historyConfig(rls), r = reserveIn(ready, x, proofFor(x), rls);
    const phase = H.historyPhase({ rules: rls, run: () => { throw new Error('read'); }, env: {}, repo: REPO, at: at(0), records: [], openPrs: [], verdict: null, write: true, apply: () => { throw new Error('write'); } }).summary;
    ok(!c.ok && /reserve_bytes/.test(c.why) && /history is unreadable or incomplete/.test(r.got.why || '') && r.doc === null && phase.write === 'stuck', `OP1575: a reserve that is ${name} is refused: no reservation, and the history is not written`, JSON.stringify({ ok: c.ok, why: r.got.why, write: phase.write }));
  }
}

// ── 10. a reviewed decision in git that releases a held merge (OP1604, night-release.mjs) ──
{
  const text = readFileSync(join(RES, 'night-release.json'), 'utf8'), PATH = 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-release.json';
  ok(R.RELEASE_PATH === PATH && text === readFileSync(join(ROOT, PATH), 'utf8') && R.parseRelease(text).ok, 'OP1604: the file in git parses, at the path the lane asks GitHub about', R.parseRelease(text).why);
  ok(R.MAX_AGE_DAYS === 7 && JSON.stringify(R.WRITES_IN) === '["dryrun"]', 'OP1604: only a dry run writes a release (a live one needs Tom\'s yes first), and a decision lasts 7 days');
  const kz = readFileSync(join(RES, '../kustomization.yaml'), 'utf8');
  ok(['json', 'mjs'].every(x => kz.includes(`\n      - resources/night-release.${x}\n`)), 'OP1604: the scripts ConfigMap carries both files');
  const src = readFileSync(join(RES, 'night-release.mjs'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  ok(!/child_process|\bfetch\s*\(|writeFile|applyHistory|callMerge|ghWrite/.test(src), 'OP1604: the module starts no process and calls no writer');

  // one merge of the lane, escalated in each of the ways the lane has
  const PR = 9001, NAME = 'ghcr.io/example/app', MERGE = sha('a'), DECIDED = sha('d'), T1 = Date.parse('2027-01-04T06:00:00Z'), DAY = 864e5, iso = n => new Date(n).toISOString(), id = `renovate-pr:${'1'.repeat(24)}`;
  const hand = { kind: 'hand', login: 'haynes-dev-bot[bot]' };
  const story = steps => steps.map(([type, from, to, o = {}], n) => H.makeEvent({ item_id: id, type, from, to, at: iso(T1 + n * 60e3), actor: { kind: 'lane' }, recorded_by: 'lane', reason: 'made up', carrier: { repo: REPO, pr: PR, head: sha('c') }, ...(n ? { attempt: 1 } : {}), ...o }));
  const START = [['observed', null, 'needed', { lane: 'A-night', class: 'cluster-change' }], ['merge-attempted', 'needed', 'in_progress', { lane: 'A-night' }], ['merged', 'in_progress', 'merged_unverified', { evidence: { merge_commit: MERGE } }]];
  const FAILED = [...START, ['verification-failed', 'merged_unverified', 'failed', { class: 'not-ready', evidence: { checks: ['pods: fail'] } }]], OPENED = [...FAILED, ['revert-opened', 'failed', 'reverting', { evidence: { revert_pr: 9002, revert_branch: 'night/revert-9001' } }]];
  const LANDED = [...OPENED, ['revert-merged', 'reverting', 'reverted_unverified', { evidence: { revert_pr: 9002, revert_commit: sha('b') } }]], up = (l, from, klass, type = 'escalated') => story([...l, [type, from, 'escalated', { class: klass }]]);
  const WAYS = { 'cannot-tell-which-change': up(START, 'merged_unverified', 'cannot-tell-which-change'), replaced: up(START, 'merged_unverified', 'replaced'), 'revert-time-box': up(OPENED, 'reverting', 'revert-time-box'), 'revert-pr-closed': up(OPENED, 'reverting', 'revert-pr-closed'),
    'revert-write-denied': up(FAILED, 'failed', 'revert-write-denied'), 'not-ready': up(LANDED, 'reverted_unverified', 'not-ready', 'recovery-failed') };
  const docOf = events => ({ ...withMarker(H.emptyDoc()), meta: { ...H.emptyDoc().meta, backfill: { at: iso(T1 - DAY), window: { since: iso(T1 - 31 * DAY), until: iso(T1 - DAY) }, query: 'q', events: 0, compare: { match: true } } },
    items: { [id]: { name: NAME, from: '1.0.0', to: '1.1.0', type: 'minor', pr: PR } }, events: structuredClone(events) });
  const NOW = T1 + 3 * DAY, gate = (doc, now = NOW) => H.pilotHistoryRefusal({ saved: { rv: '1', doc }, marker: { backfilled_at: iso(T1 - DAY) }, history: H.replay(doc) }, now, rules);
  const blocked = d => RF.rememberedReverted(H.historyItems(d), NAME, '1.1.0').length === 1;
  const entryFor = (doc, o = {}) => { const { names, ...seed } = R.releasable(H.replay(doc), doc)[0]; return { ...seed, runs: names.map(name => ({ name, version: '1.1.0' })), reason: 'the app is healthy', evidence: 'https://example.com/note', ...o }; };
  const fileOf = entry => JSON.stringify({ schema: R.RELEASE_SCHEMA, release: entry });
  // GitHub, as the lane reads it: the newest commit that changed the file, what it did, its pull request, and the revert
  const github = (text, over = {}) => { const calls = [], g = { list: [{ sha: DECIDED }], commit: { sha: DECIDED, commit: { message: 'chore: release #9001 (#9100)\n\n(#7)' }, files: [{ filename: 'x', sha: '1' }, { filename: PATH, sha: R.blobSha(text) }] },
      pull: { number: 9100, state: 'closed', merged: true, merged_at: iso(NOW - 3600e3), merge_commit_sha: DECIDED, merged_by: { login: 'haynes-dev-bot[bot]' }, base: { ref: 'main' } }, revert: { number: 9002, state: 'closed', merged_at: null }, ...over };
    return { calls, run: (cmd, argv) => { const path = argv[1].replace(`repos/${REPO}/`, ''); calls.push(path);
      const a = path === `commits?sha=main&path=${encodeURIComponent(PATH)}&per_page=1` ? g.list : path === `commits/${DECIDED}` ? g.commit : path === 'pulls/9100' ? g.pull : path === 'pulls/9002' ? g.revert : undefined;
      if (cmd !== 'gh' || argv[0] !== 'api' || argv.length !== 2 || a === undefined || a === 'throw') throw new Error(`unexpected read ${argv.join(' ')}`); return a === null ? null : JSON.stringify(a); } }; };
  const planned = (doc, entry, { over, now = NOW, paused, text = fileOf(entry), snapshot = H.replay(doc) } = {}) => { const g = github(text, over); return { ...R.planRelease({ text, history: snapshot, doc, repo: REPO, run: g.run, now, rules, paused }), calls: g.calls }; };
  const GOOD = { ok: true, why: null, notes: [], checks: ['applied: pass'] };
  const decided = (doc, entry, { facts = GOOD, mode = 'dryrun', write = true, ...o } = {}) => { const { calls, ...p } = planned(doc, entry, o); return p.status === 'check' ? R.decideRelease(p, facts, { repo: REPO, at: iso(o.now ?? NOW), mode, write }) : p; };
  const wrote = (doc, rel, at = iso(NOW)) => H.planHistory({ doc, records: [], openPrs: [], verdict: null, at, repo: REPO, cfg, rules, scan: scanOf([], iso(NOW - DAY), at), backfilling: false, renovateAuthors: AUTHORS, verifyEvents: [rel.event] });
  const says = (p, status, re) => p.status === status && re.test(p.why || '');

  for (const [klass, events] of Object.entries(WAYS)) {
    const doc = docOf(events), entry = entryFor(doc), rel = decided(doc, entry), p = rel.event ? wrote(doc, rel) : {};
    ok(entry.class === klass && entry.item === id && entry.pr === PR && entry.merge_commit === MERGE && entry.attempt === 1 && entry.escalated_at === events.at(-1).at, `OP1604 ${klass}: the log's entry names the held merge`, JSON.stringify(entry));
    ok(/still needs verification or recovery/.test(gate(doc)) && rel.status === 'ready' && p.ok && p.events.length === 1 && stateOf(p.doc, id) === 'done' && gate(p.doc) === null, `OP1604 ${klass}: held before the event, free after it`, JSON.stringify([gate(doc), rel, p.why, p.notes?.unrecorded]));
    ok(!p.doc || R.releasable(H.replay(p.doc), p.doc).length === 0, `OP1604 ${klass}: and there is nothing left to release`);
    // the app runs another version: the one from before, or an older one, is the update taken back, whatever
    // the class; a later one says nothing about this one, and the file has to say that it replaced it
    const on = (version, klass = entry.class) => { const r = decided(doc, { ...entry, class: klass, runs: [{ name: NAME, version }] }); return r.event ? [r.event.class ?? null, blocked(wrote(doc, r).doc)].join() : `${r.status}: ${r.why}`; };
    const was = klass === 'not-ready' ? ',true' : ',false', all = v => [on(v), on(v, 'replaced')].join(' / ');
    ok(on('1.1.0') === was && ['1.0.0', '0.9.0', 'v1.0.9'].every(v => all(v) === 'taken-back,true / taken-back,true'), `OP1604 ${klass}: the update's version stays remembered as bad when the app runs the one from before or an older one`, [on('1.1.0'), all('1.0.0'), all('0.9.0')].join(' | '));
    const hint = `refused: runs names 1.2.0 for ${NAME}, newer than 1.1.0: if a later merge replaced the update, say "class": "replaced"`;
    ok(on('1.2.0', 'replaced') === was && on('1.2.0') === (klass === 'replaced' ? was : hint), `OP1604 ${klass}: a later version counts only when the file says that it replaced the update, and then nothing is remembered`, all('1.2.0'));
  }
  // the three kinds of item: the entry of the log is accepted as it stands, once its empty fields are filled in
  for (const [kind, d, version] of [['renovate-pr', {}, '1.1.0'], ['image-pin', { type: 'digest', from: '7654321', to: 'ab12cd3' }, 'ab12cd3'], ['own-image', { name: '@example/tool', from: '==1.0.0', to: '==1.1.0' }, '1.1.0'],
    ['own-image', { name: 'PyYAML', pk: [['PyYAML', '6.0.4'], ['@example/tool', '2.1.0', '2.0.9'], ['python', '3.14.1-slim', '3.14.0-slim']] }, null]]) {
    const own = `${kind}:${'ab'.repeat(12)}`, kd = JSON.parse(JSON.stringify(docOf(WAYS['revert-write-denied'])).replaceAll(id, own)); kd.events = kd.events.map(({ id: _, ...e }) => H.makeEvent(e)); Object.assign(kd.items[own], d);
    const said = R.releaseLines({ status: 'none' }, R.releasable(H.replay(kd), kd)), copy = JSON.parse(said[0].slice(said[0].indexOf('{'))), to = Object.fromEntries((d.pk || []).map(([n, v]) => [n, v]));
    const rel = decided(kd, { ...copy, runs: copy.runs.map(r => ({ ...r, version: version ?? to[r.name] })), reason: 'the app is healthy', evidence: 'https://example.com/note' }), p = rel.event ? wrote(kd, rel) : {};
    ok(copy.item === own && copy.runs.length === (d.pk || [1]).length && rel.status === 'ready' && rel.event.item_id === own && !rel.event.class && p.ok && stateOf(p.doc, own) === 'done' && /still needs verification/.test(gate(kd)) && gate(p.doc) === null, `OP1604: a held ${kind} item (${copy.runs.map(r => r.name).join(', ')}) is released with the entry of the log`, JSON.stringify([rel, p.why, p.notes?.unrecorded]));
  }
  const doc = docOf(WAYS.replaced), entry = entryFor(doc), without = (o, k) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
  const free = wrote(doc, decided(doc, entry)).doc;
  ok(/a lane merge already occurred this night/.test(gate(free, T1 + 2 * 3600e3)) && gate(free, T1 + DAY) === null, 'OP1604: a release in the night of the merge allows no second merge that night');

  // the memory survives rotation: the item's events go, the base keeps it
  const taken = wrote(doc, decided(doc, { ...entry, runs: [{ name: NAME, version: '1.0.0' }] })).doc, busyWith = d => { const busy = structuredClone(d); for (let n = 0; n < 400; n++) { const x = `renovate-pr:${String(n).padStart(24, '0')}`; busy.items[x] = { name: `other${n}`, from: '1', to: '2', type: 'minor', pr: 20000 + n }; busy.events.push(H.makeEvent({ item_id: x, type: 'observed', from: null, to: 'needed', at: iso(NOW + 60e3 + n), actor: { kind: 'lane' }, recorded_by: 'lane', reason: 'other', carrier: { repo: REPO, pr: 20000 + n, head: sha('e') }, lane: 'A-night', class: 'cluster-change' })); } return busy; };
  const rotated = H.rotate(busyWith(taken), 150000);
  ok(rotated.ok && !rotated.doc.events.some(e => e.item_id === id && e.type === 'resolved') && blocked(rotated.doc) && stateOf(rotated.doc, id) === 'done', 'OP1604: also after its events left the history', JSON.stringify([rotated.ok, rotated.dropped, blocked(rotated.doc)]));

  // a hand's revert that main had before the release is what the decision looked at: no second state
  const TITLE = 'chore: update app to 1.1.0', scanned = (d, mergedAt, verifyEvents = []) => { const t = iso(NOW + 1800e3);
    const p = H.planHistory({ doc: d, records: [], openPrs: [], verdict: null, at: t, repo: REPO, cfg, rules, backfilling: false, renovateAuthors: AUTHORS, verifyEvents, reverts: new Map([[9050, { targets: [PR], titles: new Map([[PR, TITLE]]) }]]),
      scan: scanOf([{ number: 9050, title: `Revert "${TITLE}"`, author: { login: 'app/haynes-dev-bot' }, mergedAt, mergedBy: { login: 'app/haynes-dev-bot' }, mergeCommit: { oid: sha('8') }, labels: [], files: [] }], iso(NOW - DAY), t) }); return p.ok ? stateOf(p.doc, id) : p.why; };
  ok(scanned(taken, iso(NOW - 7200e3)) === 'done' && scanned(taken, iso(NOW + 60e3)) === 'reverted_unverified' && scanned(doc, iso(NOW - 7200e3)) === 'escalated' && scanned(doc, iso(NOW - 7200e3), [decided(doc, entry).event]) === 'done', 'OP1604: the hand\'s revert that the decision looked at does not hold the lane again; one after it does', [scanned(taken, iso(NOW - 7200e3)), scanned(taken, iso(NOW + 60e3))].join());

  // ... but one between the decision and the event is new: Flux had not applied it when the lane read the app
  const free2 = wrote(doc, decided(doc, entry)), between = iso(NOW - 1800e3), ev = free2.events[0];
  ok(ev.at === iso(NOW - 3600e3) && ev.recorded_at === iso(NOW) && RF.checkEvent(ev).length === 0, 'OP1604: the event has the time of the decision, and when it was written beside it', JSON.stringify(ev));
  ok(scanned(free2.doc, between) === 'reverted_unverified' && scanned(doc, between, [decided(doc, entry).event]) === 'reverted_unverified' && scanned(free2.doc, iso(NOW - 3600e3)) === 'reverted_unverified' && scanned(taken, between) === 'done', 'OP1604: a revert merged after the decision is recorded, in the same run or a later one; not when the file already said that the update was taken back', [scanned(free2.doc, between), scanned(doc, between, [decided(doc, entry).event]), scanned(taken, between)].join());

  // ... and a release of one merge says nothing about a revert of another
  const beside = docOf(story([...START, ['verified', 'merged_unverified', 'done', { evidence: { checks: ['pods: pass'] } }]])), id2 = `renovate-pr:${'2'.repeat(24)}`;
  beside.items[id2] = { ...beside.items[id], pr: 9003 }; beside.events.push(...free.events.map(({ id: _, ...e }) => H.makeEvent({ ...e, item_id: id2, carrier: { ...e.carrier, pr: 9003 } })));
  ok(stateOf(beside, id2) === 'done' && scanned(beside, iso(NOW - 7200e3)) === 'reverted_unverified', 'OP1604: the release of one merge does not hide the revert of another', JSON.stringify([H.replay(beside).errors, scanned(beside, iso(NOW - 7200e3))]));

  // ── what the file may say ──
  ok(R.parseRelease(fileOf(entry)).ok && R.parseRelease(fileOf({ ...entry, app_check: 'none' })).ok && R.parseRelease(fileOf(null)).entry === null, 'OP1604: a complete entry, with or without app_check, and null are read');
  for (const [name, t] of [['no JSON', '{'], ['a list', '[]'], ['nothing', ''], ['null', 'null'], ['another schema', JSON.stringify({ schema: 'x', release: null })], ['no release', JSON.stringify({ schema: R.RELEASE_SCHEMA })], ['a field beside release', JSON.stringify({ schema: R.RELEASE_SCHEMA, release: null, more: 1 })],
    ['a list of entries', fileOf([entry])], ['release false', fileOf(false)], ['an unknown field', fileOf({ ...entry, to: 'done' })], ['a prototype name as a field', fileOf(entry).replace('"item"', '"constructor":1,"item"')], ...Object.keys(entry).map(k => [`no ${k}`, fileOf(without(entry, k))]),
    ...[['item', 'renovate-pr:1'], ['item', 5], ...['renovate-pr', 'image-pin', 'own-image'].flatMap(k => [`${k}:${'1'.repeat(23)}`, `${k}:${'1'.repeat(25)}`, `${k}:${'g'.repeat(24)}`, `x${k}:${'1'.repeat(24)}`]).concat(`other:${'1'.repeat(24)}`, '1'.repeat(24)).map(v => ['item', v]), ['pr', '9001'], ['pr', 0], ['merge_commit', 'aaaaaaa'], ['merge_commit', null], ['attempt', 1.5], ['attempt', '1'], ['class', ''], ['class', 'Replaced'], ['escalated_at', '2027-01-04'], ['escalated_at', 'soon'], ['escalated_at', 5], ['runs', []], ['runs', {}], ['runs', [{ name: NAME }]],
      ['runs', [{ name: NAME, version: '' }]], ['runs', [{ name: NAME, version: '1 or 2' }]], ['runs', [{ name: NAME, version: '1.1.0', digest: 'x' }]], ['runs', [entry.runs[0], entry.runs[0]]], ['runs', [{ name: 'library/redis', version: '1' }, { name: 'docker.io/library/redis', version: '2' }]],
      ['reason', ''], ['reason', 'x'.repeat(161)], ['reason', 'two\nlines'], ['reason', ' x'], ['reason', 'a \u202e b'], ['evidence', 'http://example.com/x'], ['evidence', 'https:///x'], ['evidence', 'https://a b'], ['evidence', ''], ['app_check', 'ok'], ['app_check', null], ['app_check', true]].map(([k, v]) => [`${k} = ${JSON.stringify(v).slice(0, 60)}`, fileOf({ ...entry, [k]: v })]),
    ['a reason with a private address', fileOf({ ...entry, reason: 'reached it on 10.1.2.3' })], ['evidence with a credential', fileOf({ ...entry, evidence: 'https://user:hunter2222@example.com/x' })]]) {
    const p = planned(doc, null, { text: t });
    ok(p.status === 'unreadable' && p.why && p.calls.length === 0 && !/hunter2222|10\.1\.2\.3/.test(p.why), `OP1604: a file with ${name} is refused as unreadable, before any read`, JSON.stringify(p));
  }

  // ... and says so in a few words, on one line
  const many = Object.fromEntries(Array.from({ length: 5000 }, (_, n) => [`x\n${n}\u202e`, 1])), long1 = `https://example.com/${'y'.repeat(270)}`;
  for (const [name, p] of [['5,000 unknown fields', planned(doc, null, { text: fileOf({ ...entry, ...many }) })], ['a class of 290 characters', planned(doc, { ...entry, class: 'z'.repeat(290) })], ['50 other packages', planned(doc, { ...entry, runs: Array.from({ length: 50 }, (_, n) => ({ name: `${long1}${n}`, version: '1' })) })]])
    ok(['unreadable', 'refused'].includes(p.status) && p.why.length > 200 && p.why.length <= 300 && !/[\p{Cc}\p{Cf}]/u.test(p.why) && p.calls.length === 0, `OP1604: ${name}: refused in at most 300 characters`, `${p.status} ${p.why.length}`);

  // ── only the merge that is held now ──
  for (const [name, o, re] of [['another item', { item: `renovate-pr:${'2'.repeat(24)}` }, /^the history does not hold its item$/], ['another PR', { pr: 9009 }, /^the file says pr 9009, the history has 9001$/], ['another commit', { merge_commit: sha('9') }, /^the file says merge commit 9{40}, the history has a{40}$/],
    ['another attempt', { attempt: 2 }, /^the file says attempt 2, the history has 1$/], ['another class', { class: 'unknown' }, /^the file says class unknown, the history has replaced$/], ['another class for a version from before', { class: 'unknown', runs: [{ name: NAME, version: '1.0.0' }] }, /^the file says class unknown, the history has replaced$/], ['another time', { escalated_at: iso(T1) }, /^the file says escalated at 2027-01-04T06:00:00\.000Z, the history has /],
    ['another package', { runs: [{ name: 'ghcr.io/example/other', version: '1.1.0' }] }, /^runs names ghcr\.io\/example\/other, the update is of ghcr\.io\/example\/app$/], ['one package too many', { runs: [...entry.runs, { name: 'ghcr.io/example/other', version: '1' }] }, /^runs names /]]) {
    const p = planned(doc, { ...entry, ...o });
    ok(says(p, 'refused', re) && p.calls.length === 0, `OP1604: ${name} is refused, before any read`, JSON.stringify(p));
  }
  const two = docOf(WAYS.replaced); two.items[id].pk = [[NAME, '1.1.0', '1.0.0'], ['ghcr.io/example/side', '2.0.0', '1.9.0']];
  ok(says(planned(two, entry), 'refused', /^runs names ghcr\.io\/example\/app, the update is of ghcr\.io\/example\/app, ghcr\.io\/example\/side$/) && planned(two, { ...entry, runs: [{ name: 'ghcr.io/example/side', version: '1.9.0' }, entry.runs[0]] }).status === 'check', 'OP1604: every package of a group must be named');
  ok(decided(two, { ...entry, runs: [{ name: 'ghcr.io/example/side', version: '1.9.0' }, entry.runs[0]] }).event.class === 'taken-back', 'OP1604: one package back on its old version is an update taken back');
  const group = (a, b, klass = 'replaced', from = WAYS['revert-write-denied']) => { const d = docOf(from); d.items[id].pk = two.items[id].pk; const r = decided(d, { ...entryFor(d), class: klass, runs: [{ name: NAME, version: a }, { name: 'ghcr.io/example/side', version: b }] }); return r.event ? r.event.class ?? 'free' : r.why; };
  ok(group('1.2.0', '2.0.0') === 'free' && group('1.2.0', '1.9.0') === 'taken-back' && /^runs names 2\.1\.0 for ghcr\.io\/example\/side, newer than 2\.0\.0: /.test(group('1.0.0', '2.1.0', 'revert-write-denied')), 'OP1604: each package of a group follows the same rule, and one that went back marks the whole update', [group('1.2.0', '2.0.0'), group('1.2.0', '1.9.0'), group('1.0.0', '2.1.0', 'revert-write-denied')].join(' | '));
  const same2 = docOf(WAYS.replaced); same2.items[id].pk = [[NAME, '1.1.0', '1.0.0'], [NAME, '1.1.0', '1.0.5']];
  ok(entryFor(same2).runs.length === 1 && decided(same2, entryFor(same2)).status === 'ready', 'OP1604: a package that the update moves from two old versions is named once', JSON.stringify(decided(same2, entryFor(same2))));
  ok(says(planned(free, entry), 'refused', /^its item is done now, not escalated$/), 'OP1604: an entry works once');
  for (const to of ['reverted', 'closed']) { const d = docOf([...WAYS.replaced, H.makeEvent({ item_id: id, type: 'resolved', from: 'escalated', to, at: iso(T1 + DAY), actor: hand, recorded_by: 'lane', attempt: 1, reason: 'by hand', carrier: { repo: REPO, pr: PR } })]);
    ok(says(planned(d, entry), 'refused', new RegExp(`^its item is ${to} now`)) && R.releasable(H.replay(d), d).length === 0, `OP1604: an item that is ${to} is never released`, JSON.stringify([H.replay(d).errors, planned(d, entry)])); }
  const unknown = docOf(story([...START.slice(0, 2), ['merge-unknown', 'in_progress', 'merge_unknown', { class: 'merge-outcome-unread', evidence: { merge_call: 'x' } }]]));
  ok(R.releasable(H.replay(unknown), unknown).length === 0 && says(planned(unknown, { ...entry }), 'refused', /merge_unknown/), 'OP1604: nor one whose merge was never read');
  const others = docOf(story([START[0], ['merged', 'needed', 'merged_unverified', { actor: { kind: 'renovate', login: 'renovate[bot]' }, evidence: { merge_commit: MERGE } }], ['escalated', 'merged_unverified', 'escalated', { class: 'replaced' }]]));
  ok(!H.replay(others).errors.length && R.releasable(H.replay(others), others).length === 0 && says(planned(others, entry), 'refused', /no merge of the lane/), 'OP1604: nor a merge that is not the lane\'s', JSON.stringify([H.replay(others).errors, planned(others, entry)]));
  // rotation dropped the event that escalated it: the class is unknown, and the file must say so
  const thin = H.rotate({ ...busyWith(doc) }, 150000).doc, tentry = entryFor(thin);
  ok(!thin.events.some(e => e.item_id === id) && tentry.class === 'unknown' && tentry.escalated_at === entry.escalated_at && decided(thin, tentry).status === 'ready' && says(planned(thin, entry), 'refused', /^the file says class replaced, the history has unknown$/), 'OP1604: an escalated merge whose events left the history can still be released', JSON.stringify(tentry));

  // ── who decided, and when ──
  const pull = o => ({ over: { pull: { ...github('').pull, number: 9100, state: 'closed', merged: true, merged_at: iso(NOW - 3600e3), merge_commit_sha: DECIDED, merged_by: { login: 'haynes-dev-bot[bot]' }, base: { ref: 'main' }, ...o } } }), by = login => pull({ merged_by: login === null ? null : { login } });
  const change = o => ({ over: { commit: { sha: DECIDED, commit: { message: 'x (#9100)' }, files: [{ filename: PATH, sha: R.blobSha(fileOf(entry)) }], ...o } } });
  ok(R.blobSha('') === 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' && R.blobSha('hello\n') === 'ce013625030ba8dba906f756967f9e9ca394464a', 'OP1604: blobSha is git\'s own hash of the file');
  const fine = planned(doc, entry);
  ok(fine.status === 'check' && fine.decision.by.kind === 'hand' && fine.decision.pr === 9100 && fine.decision.sha === DECIDED && fine.until === iso(NOW - 3600e3 + 7 * DAY) && fine.calls.join() === `commits?sha=main&path=${encodeURIComponent(PATH)}&per_page=1,commits/${DECIDED},pulls/9100`, 'OP1604: three reads prove the decision', JSON.stringify(fine));
  const byPerson = decided(doc, entry, by('some-person'));
  ok(byPerson.by === 'person' && JSON.stringify(byPerson.event.actor) === '{"kind":"person","login":"some-person"}' && stateOf(wrote(doc, byPerson).doc, id) === 'done', 'OP1604: a person may decide too, and the event names that person', JSON.stringify(byPerson));
  for (const [name, o, status, re] of [['the lane\'s own login', by('haynes-ops-bot[bot]'), 'refused', /\(shepherd\)/], ['Renovate', by('renovate[bot]'), 'refused', /\(renovate\)/], ['another bot', by('other[bot]'), 'refused', /\(unknown\)/], ['nobody', by(null), 'waits', /^unreadable: who merged/],
    ['a commit list GitHub does not give', { over: { list: null } }, 'waits', /^unreadable: the newest commit/], ['an empty commit list', { over: { list: [] } }, 'waits', /^unreadable: the newest commit/], ['a read that throws', { over: { commit: 'throw' } }, 'waits', /^unreadable: what/], ['another one', { over: { pull: 'throw' } }, 'waits', /^unreadable: pull request 9100/], ['a commit GitHub does not give', { over: { commit: null } }, 'waits', /^unreadable: what dddddddd did/],
    ['another commit than asked for', change({ sha: sha('e') }), 'waits', /^unreadable: what/], ['a commit without the file', change({ files: [{ filename: 'other', sha: R.blobSha(fileOf(entry)) }] }), 'waits', /^unreadable: what/], ['a commit that removed it', change({ files: [{ filename: PATH, sha: null }] }), 'waits', /another version of the file/],
    ['another text on main', change({ files: [{ filename: PATH, sha: R.blobSha('{}') }] }), 'waits', /^this run has another version of the file than main \(dddddddd\)$/], ['a commit without a PR number', change({ commit: { message: 'chore: release #9100' } }), 'refused', /names no pull request/], ['a number only in the text below', change({ commit: { message: 'chore: release\n\nx (#9100)' } }), 'refused', /names no pull request/],
    ['a pull request GitHub does not give', { over: { pull: null } }, 'waits', /^unreadable: pull request 9100/], ['another number', pull({ number: 9101 }), 'refused', /is not the merge/], ['a pull request not merged', pull({ merged: false }), 'refused', /is not the merge/], ['another merge commit', pull({ merge_commit_sha: sha('e') }), 'refused', /is not the merge/],
    ['another base', pull({ base: { ref: 'dev' } }), 'refused', /is not the merge/], ['no merge time', pull({ merged_at: null }), 'refused', /is not the merge/], ['a merge time to come', pull({ merged_at: iso(NOW + 1000) }), 'refused', /is not the merge/], ['a decision of 7 days and a second', pull({ merged_at: iso(NOW - 7 * DAY - 1000) }), 'refused', /older than 7 days/]]) {
    const p = planned(doc, entry, o);
    ok(says(p, status, re) && p.item === id && p.pr === PR, `OP1604: ${name}: ${status}`, JSON.stringify(p));
  }
  ok(planned(doc, entry, pull({ merged_at: iso(NOW - 7 * DAY) })).status === 'check', 'OP1604: at exactly 7 days it still counts');
  const reverting = docOf(WAYS['revert-time-box']), rentry = entryFor(reverting);
  ok(planned(reverting, rentry).calls.at(-1) === 'pulls/9002' && says(planned(reverting, rentry, { over: { revert: { number: 9002, state: 'open' } } }), 'waits', /^still open: its revert, pull request 9002$/) && says(planned(reverting, rentry, { over: { revert: null } }), 'waits', /^unreadable: its revert, pull request 9002$/), 'OP1604: a revert that is still open, or cannot be read, holds the release');
  // the lane's own revert, merged by somebody: before the decision the facts show it; after it, nobody looked at it
  const merged = (at, o) => planned(reverting, { ...rentry, ...o }, { over: { revert: { number: 9002, state: 'closed', merged: true, merged_at: at } } }), back = { runs: [{ name: NAME, version: '1.0.0' }] };
  ok(merged(iso(NOW - 7200e3)).status === 'check' && [between, iso(NOW - 3600e3), iso(NOW)].every(t => says(merged(t), 'refused', /^its revert, pull request 9002, was merged after the decision$/) && merged(t, back).status === 'check'), 'OP1604: its revert merged after the decision refuses the release, unless the file says that the app runs the old version', JSON.stringify([merged(iso(NOW - 7200e3)), merged(between), merged(between, back)]));
  ok([undefined, '', 'soon', iso(NOW + 1000)].every(t => says(merged(t), 'waits', /^unreadable: its revert, pull request 9002$/)), 'OP1604: whether and when it was merged must be readable');
  const errs = H.replay(doc); errs.errors.push('x');
  ok([planned(doc, entry, { paused: 'x' }), planned(doc, entry, { snapshot: null }), planned(null, entry, { snapshot: H.replay(doc) }), planned(doc, entry, { snapshot: errs })].every((p, n) => says(p, 'waits', n ? /^unreadable: the history$/ : /^the lane is paused$/) && p.calls.length === 0), 'OP1604: a paused lane, or a history that cannot be read, waits and reads nothing');

  // ── the event ──
  ok(says(decided(doc, entry, { facts: null }), 'waits', /^unreadable: the facts of the app/) && says(decided(doc, entry, { facts: { ok: false, why: 'image: waiting (x)' } }), 'waits', /^image: waiting \(x\)$/), 'OP1604: no facts, or one that does not pass: no event');
  ok(says(decided(doc, entry, { mode: 'live' }), 'waits', /a live run does not write a release/) && says(decided(doc, entry, { mode: 'other' }), 'waits', /does not write/) && says(decided(doc, entry, { write: false }), 'waits', /a local run/) && [decided(doc, entry, { mode: 'live' }), decided(doc, entry, { write: false })].every(r => !r.event), 'OP1604: a live run and a local run write no event');
  const noted = decided(doc, { ...entry, app_check: 'none' }, { facts: { ...GOOD, notes: ['the app has no check of its own, so the lane did not check that it answers'] } });
  ok(/^released through #9100: the app is healthy; the app has no check of its own/.test(noted.event.reason) && noted.notes.length === 1, 'OP1604: what the lane did not check is in the event and in the log line', noted.event.reason);
  const drilled = docOf(story([...START, ['verified', 'merged_unverified', 'done', { evidence: { checks: ['pods: pass'] } }], ['drill-requested', 'done', 'failed', { drill: true, attempt: 2 }], ['escalated', 'failed', 'escalated', { drill: true, attempt: 2, class: 'revert-write-denied' }]]));
  const dr = H.replay(drilled).errors.length ? null : decided(drilled, { ...entryFor(drilled), runs: [{ name: NAME, version: '1.0.0' }] }), drp = dr?.event && wrote(drilled, dr);
  ok(drp?.ok && dr.event.drill === true && !dr.event.class && stateOf(drp.doc, id) === 'done' && !blocked(drp.doc), 'OP1604: a drill that got stuck is released too, and its version is not remembered as bad', JSON.stringify([H.replay(drilled).errors, dr, drp?.notes?.unrecorded]));
  ok(decided(drilled, { ...entryFor(drilled), runs: [{ name: NAME, version: '1.2.0' }] }).event && !decided(drilled, { ...entryFor(drilled), runs: [{ name: NAME, version: '1.2.0' }] }).event.class, 'OP1604: after a drill any version will do');
  // versions as the inventories write them; type: what the history says about the update
  const long = (h, n = '0') => `sha256:${h}${n.repeat(64 - h.length)}`, inHex = (to, runs, { type = 'digest', klass, from = '7654321' } = {}) => { const d = docOf(WAYS['cannot-tell-which-change']); Object.assign(d.items[id], { to, type, from }); const r = decided(d, { ...entryFor(d), runs: [{ name: NAME, version: runs }], ...(klass && { class: klass }) }); return r.event ? r.event.class ?? 'free' : `${r.status}: ${r.why}`; };
  ok(inHex('1.1.0', 'v1.1.0', { type: 'minor' }) === 'free' && inHex('ab12cd3', long('ab12cd3')) === 'free' && inHex(long('ab12cd3'), 'ab12cd3') === 'free' && inHex('1234567', long('1234567')) === 'free' && inHex('ab12cd3', long('ab12cd3'), { type: 'digest+minor' }) === 'free', 'OP1604: v1.1.0 is 1.1.0 and a short digest is its long one, also one of digits only');
  const other = [['ab12cd3', 'ab12cd4'], ['1234567', long('1234568')], [null, '1.1.0', { type: 'minor' }], ['1.1.0', long('ab12cd3'), { type: 'minor' }], ['ab12cd3', long('ab12cd4'), { type: 'digest+minor' }], ['1234567', '12345678', { type: 'minor' }], ['1234567', '1234566'], ['99ab12c', '1.1.0', { type: 'minor' }], ['ab12cd3', 'ab12cd4', { from: null }]];
  ok(other.every(([to, v, o]) => new RegExp(`^refused: runs names ${v} for ${NAME}, ${v === '12345678' ? `newer than ${to}: if` : `and its order with ${to} is not readable: only if`} a later merge replaced the update, say "class": "replaced"$`).test(inHex(to, v, o)) && inHex(to, v, { ...o, klass: 'replaced' }) === 'free'), 'OP1604: a digest has no order: another one counts only when the file says that it replaced the update', JSON.stringify(other.map(([to, v, o]) => [inHex(to, v, o), inHex(to, v, { ...o, klass: 'replaced' })])));
  ok(['7654321', long('7654321')].every(v => inHex('ab12cd3', v) === 'taken-back' && inHex('ab12cd3', v, { klass: 'replaced' }) === 'taken-back') && inHex(null, '1.0.0', { type: 'minor', from: '1.0.0', klass: 'replaced' }) === 'taken-back' && inHex('1.1.0', '1.2.0', { type: 'minor', from: '1.2.0', klass: 'replaced' }) === 'taken-back' && inHex('ab12cd3', '1.1.0', { type: 'minor', from: '1.1.0' }) === 'taken-back', 'OP1604: the version from before is always the update taken back, also when it cannot be compared or is the higher one');
  ok(['1.2.0-ls5', '1.2.0-ls7', '1.2'].every(v => inHex('1.2.0-ls6', v, { type: 'minor', klass: 'replaced' }) === 'taken-back') && inHex('1.2.0-ls6', '1.2.1-ls1', { type: 'minor', klass: 'replaced' }) === 'free', 'OP1604: a version that differs only behind its numbers is not newer');
  // tags without an order: the file is told so, also when the app runs an older one
  const DATED = { type: 'minor', from: 'RELEASE.2026-08-15' }, dated = (v, o) => inHex('RELEASE.2026-09-01', v, { ...DATED, ...o });
  ok(['RELEASE.2026-08-01', 'RELEASE.2026-10-01', 'latest'].every(v => dated(v) === `refused: runs names ${v} for ${NAME}, and its order with RELEASE.2026-09-01 is not readable: only if a later merge replaced the update, say "class": "replaced"`) && dated('RELEASE.2026-08-15') === 'taken-back' && dated('RELEASE.2026-09-01') === 'free',
    'OP1604: for tags without an order "replaced" is not the advice, only what is right after a later merge', dated('RELEASE.2026-08-01'));
  // one image written as 18.7 in one file and 18.7.0 in another (#4872, #5002): one version, and nothing else is
  const twoWays = v => { const d = docOf(WAYS['cannot-tell-which-change']); Object.assign(d.items[id], { to: '18.7', from: '18.6', pk: [[NAME, '18.7', '18.6'], [NAME, '18.7.0', '18.6.0']] }); const r = decided(d, { ...entryFor(d), runs: [{ name: NAME, version: v }] }); return r.event ? r.event.class ?? 'free' : r.why; };
  ok(['18.7', '18.7.0', 'v18.7.0'].every(v => twoWays(v) === 'free') && ['18.6', '18.6.0', '18.5.2', '18'].every(v => twoWays(v) === 'taken-back') && ['18.7.1', '18.70'].every(v => /^runs names .*, newer than 18\.7: /.test(twoWays(v))), 'OP1604: 18.7 and 18.7.0 are one version, and a healthy one is not marked as bad', JSON.stringify(['18.7', '18.7.0', '18.6', '18.6.0', '18', '18.7.1', '18.70'].map(twoWays)));
  ok([['18.7.0', '18.7'], ['18.7', '18.7.0'], ['19.0', '19.0.0'], ['==6.0', '6.0.0']].every(([to, v]) => inHex(to, v, { type: 'minor' }) === 'free') && [['18.7.0-ls5', '18.7-ls5'], ['18.7.0-ls5', '18.7.0'], ['18.7', '18.7.0-ls5'], ['19.0', '19'], ['19', '19.0.0'], ['1.2.0-ls6', '1.2.0-ls5'], ['1.2.0.0', '1.2']].every(([to, v]) => inHex(to, v, { type: 'minor' }) === 'taken-back'), 'OP1604: only the last .0 of three numbers may be missing, with nothing behind it');
  const tag = (o = {}) => inHex('ab12cd3', '1.1.0', o);
  ok([tag(), tag({ klass: 'replaced' }), tag({ from: '1.1.0' }), tag({ type: 'digest+minor', klass: 'replaced' }), inHex('1234567', '2026.12', { klass: 'replaced' })].every(x => /^refused: runs names (1\.1\.0|2026\.12) for ghcr\.io\/example\/app, an update of a digest: name the digest that runs$/.test(x)), 'OP1604: for an update of a digest a tag does not say what runs', tag());
  const typed = (type, d = docOf(WAYS.replaced)) => { d.items[id].type = type; d.items[id].to = 'ab12cd3'; return planned(d, { ...entryFor(d), runs: [{ name: NAME, version: 'ab12cd3' }] }); };
  const drillOf = type => { const d = structuredClone(drilled); Object.assign(d.items[id], { type, to: 'ab12cd3' }); return planned(d, { ...entryFor(d), runs: [{ name: NAME, version: '1.1.0' }] }); };
  ok(drillOf('digest').status === 'check' && drillOf('digest').digest === false && drillOf('digest').back === false, 'OP1604: none of that is asked after a drill', JSON.stringify(drillOf('digest')));
  ok(typed('digest').digest === true && typed('minor').digest === false && typed('digest').merged === iso(T1 + 120e3) && planned(thin, tentry).merged === iso(T1 + 120e3), 'OP1604: the facts are told that it is a digest, and when the held merge was made', JSON.stringify([typed('digest'), planned(thin, tentry)]));

  // ── after the write ──
  const rel = decided(reverting, rentry), after = (s, d = reverting) => R.settleRelease(rel, { summary: s, ctx: { doc: d } }), written = wrote(reverting, rel).doc;
  ok(after({ written: true }, written).status === 'written' && !('event' in after({ written: true }, written)), 'OP1604: written only when the history holds the event');
  for (const [s, d, re] of [[{ written: true }, reverting, /^not written: the history does not confirm it$/], [{ written: false, write: 'conflict' }, written, /^not written: conflict$/], [{ written: false, write: 'stuck', why_not: 'marker lost' }, written, /^not written: marker lost$/], [{ error: 'boom' }, null, /^not written: boom$/],
    [{ written: true, notes: { unrecorded: [{ item: id, type: 'resolved', why: 'not legal' }] } }, reverting, /^not written: not legal$/]]) ok(says(after(s, d), 'waits', re), `OP1604: ${re.source}`, JSON.stringify(after(s, d)));
  ok(says(R.settleRelease(rel, null), 'waits', /does not confirm/) && R.settleRelease({ status: 'refused', why: 'x' }, null).status === 'refused', 'OP1604: no history phase, no release');

  // ── words ──
  const H1 = { item: id, pr: PR, state: 'escalated' }, H2 = { item: 'renovate-pr:x', pr: 9009, state: 'escalated' };
  ok([[{ status: 'none' }, null, null], [{ status: 'unreadable', why: 'x' }, 'refused', 'refused'], [{ status: 'refused', item: id, pr: PR }, 'refused', null], [{ status: 'refused', item: 'x', pr: PR }, 'refused', null], [{ status: 'waits', item: id, pr: PR }, 'waits', null], [{ status: 'written', item: id, pr: PR }, null, null], [null, null, null]]
    .every(([r, a, b]) => R.releaseState(r, H1) === a && R.releaseState(r, H2) === b), 'OP1604: the message\'s word is about the merge the file names, and about each one when nobody can read the file');
  ok(R.releaseLines({ status: 'none' }, []).length === 0 && R.releaseLines({ status: 'waits', pr: 1, why: 'x' }).join() === 'release: PR 1 NOT YET: x; nothing written; read again next run', 'OP1604: nothing held and no entry: no line');
}

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
