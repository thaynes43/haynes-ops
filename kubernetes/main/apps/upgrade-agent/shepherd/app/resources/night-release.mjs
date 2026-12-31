// night-release.mjs: a reviewed decision in git that releases the night lane from one merge of its own
// (OP1604). Why: .agents/handoffs/2026-12-30-night-lane-release-design.md. Steps: the runbook.
//
// This module checks night-release.json against the history and GitHub, reads the facts of the app
// again with the verifier's functions, and makes the one `resolved` event, which historyPhase writes.
// FAIL CLOSED: whatever is missing, unreadable, waiting or changed writes nothing; the log says why.
import { createHash } from 'node:crypto';
import * as L from './lane-classify.mjs';
import * as M from './night-merge.mjs';
import * as H from './upgrade-history.mjs';
import * as V from './night-verify.mjs';
import { attemptCount, versionKind } from './record-format.mjs';

export const RELEASE_SCHEMA = 'haynes.upgrade-release/v1';
export const RELEASE_PATH = 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-release.json';
// Not fields of the file. A live run checks a release and does not write it, until Tom says yes.
export const MAX_AGE_DAYS = 7;
export const WRITES_IN = ['dryrun'];

const SHA = /^[0-9a-f]{40}$/;
const iso = ms => new Date(ms).toISOString();
const short = s => String(s || '').slice(0, 8);
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o);
const count = n => Number.isSafeInteger(n) && n > 0;
const line = (s, max) => typeof s === 'string' && s === s.trim() && s.length > 0 && s.length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
const word = s => line(s, 300) && !/\s/.test(s);
// a why can quote the file
const cut = s => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?').slice(0, 300);

// ── the file ──
// The first six name one held merge; runs is what the app runs now. app_check (optional): "none" says
// that the app has no check of its own.
const IDENTITY = ['pr', 'merge_commit', 'attempt', 'escalated_at'];
const FIELDS = {
  item: v => word(v) && /^(renovate-pr|image-pin|own-image):[0-9a-f]{24}$/.test(v), pr: count, merge_commit: v => word(v) && SHA.test(v), attempt: count,
  class: v => word(v) && /^[a-z0-9-]+$/.test(v), escalated_at: v => word(v) && Number.isFinite(Date.parse(v)) && iso(Date.parse(v)) === v,
  runs: v => Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every(r => plain(r) && Object.keys(r).sort().join() === 'name,version' && word(r.name) && word(r.version))
    && new Set(v.map(r => V.normRepo(r.name))).size === v.length,
  reason: v => line(v, 160), evidence: v => word(v) && /^https:\/\/[^/]/.test(v), app_check: v => v === 'none',
};
export function parseRelease(text) {
  const bad = why => ({ ok: false, why: cut(why) }), file = parse(text);
  if (!plain(file) || Object.keys(file).sort().join() !== 'release,schema' || file.schema !== RELEASE_SCHEMA) return bad(`it is not { "schema": "${RELEASE_SCHEMA}", "release": ... }`);
  const e = file.release;
  if (e === null) return { ok: true, entry: null };
  const unknown = Object.keys(e).filter(k => !Object.hasOwn(FIELDS, k)), wrong = Object.keys(FIELDS).filter(k => (k !== 'app_check' || Object.hasOwn(e, k)) && !FIELDS[k](e[k]));
  if (unknown.length || wrong.length) return bad(`release has ${unknown.length ? 'an unknown' : 'no valid'} ${(unknown.length ? unknown : wrong).map(k => k.slice(0, 40)).join(', ')}`);
  const secret = M.secretShape(e.reason) || M.secretShape(e.evidence);
  return secret ? bad(`its reason or evidence is shaped like ${secret}`) : { ok: true, entry: e };
}

// ── the held merge ──
// The class is that of the event that escalated it: "unknown" once rotation has dropped that event.
const identityOf = (id, item, doc) => ({ item: id, pr: item.rollback.pr, merge_commit: item.rollback.sha, attempt: attemptCount(item),
  class: doc.events.findLast(e => e.item_id === id && ['escalated', 'recovery-failed'].includes(e.type))?.class ?? 'unknown', escalated_at: item.observed_at });
// each package once: an update may move one from two old versions
const namesOf = l => [...new Map(l.map(p => [V.normRepo(p.name), p.name])).values()];
export const releasable = (history, doc) => [...(history?.items || [])].filter(([, { item }]) => item.state === 'escalated' && item.rollback)
  .map(([id, { item }]) => ({ ...identityOf(id, item, doc), names: namesOf(V.packagesOf(doc.items[id] || {})) }));

function mismatch(entry, history, doc) {
  const item = history.items.get(entry.item)?.item;
  if (!item) return 'the history does not hold its item';
  if (item.state !== 'escalated') return `its item is ${item.state} now, not escalated`;
  if (!item.rollback) return 'the history has no merge of the lane for its item';
  const has = identityOf(entry.item, item, doc), k = IDENTITY.find(f => entry[f] !== has[f]);
  if (k) return `the file says ${k.replace('_', ' ')} ${entry[k]}, the history has ${has[k]}`;
  const names = l => namesOf(l).map(V.normRepo).sort().join(', '), wanted = names(V.packagesOf(doc.items[entry.item] || {}));
  return names(entry.runs) === wanted ? null : `runs names ${names(entry.runs)}, the update is of ${wanted || 'no known package'}`;
}

// The app runs another version than the update's. Not newer: the update was taken back, and stays
// remembered as bad (upgrade-history.mjs track). Newer, or a digest (no order): a later merge replaced
// it, and the file has to say so. A drill's version was good.
const bare = v => L.bareVersion(String(v ?? '').replace(/^sha256:/, '')), hex = v => /^[0-9a-f]{7,64}$/.test(bare(v));
// 18.7 is 18.7.0, and nothing else is: not 18, not 18.7.0-ls5
const zeros = v => bare(v).replace(/^(\d+\.\d+)\.0$/, '$1');
const same = (a, b, digest) => zeros(a) === zeros(b) || (digest && hex(b) && (bare(a).startsWith(bare(b)) || bare(b).startsWith(bare(a))));
function versionsOf(entry, desc, drill) {
  const kind = V.versionKindOf(desc.type), r = { digest: !drill && kind === 'digest', other: false, back: false, why: null };
  for (const p of drill ? [] : V.packagesOf(desc)) {
    const v = entry.runs.find(x => V.normRepo(x.name) === V.normRepo(p.name)).version, digest = r.digest || (kind === 'either' && versionKind(p.to) === 'digest');
    // under a tag the image fact takes any digest
    if (digest && !hex(v)) r.why ??= `runs names ${v} for ${p.name}, an update of a digest: name the digest that runs`;
    if (same(v, p.to, digest)) continue;
    r.other = true;
    const order = !digest && [v, p.to].every(x => versionKind(x) === 'semver') ? L.compareVersions(v, p.to) : NaN;
    if (same(v, p.from, digest) || order <= 0) r.back = true;
    else if (entry.class !== 'replaced') r.why ??= `runs names ${v} for ${p.name}, ${order > 0 ? `newer than ${p.to}: if` : `and its order with ${p.to} is not readable: only if`} a later merge replaced the update, say "class": "replaced"`;
  }
  return r;
}

export const blobSha = text => { const b = Buffer.from(text, 'utf8'); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex'); };
// The newest commit on main that changed the file made exactly the mounted copy, in a pull request
// that a session or a person merged at most MAX_AGE_DAYS ago.
export function readDecision(text, { repo, run, now, rules }) {
  const api = path => { try { return parse(run('gh', ['api', `repos/${repo}/${path}`], { allowFail: true })); } catch { return null; } };
  const waits = why => ({ status: 'waits', why }), refused = why => ({ status: 'refused', why });
  const sha = api(`commits?sha=main&path=${encodeURIComponent(RELEASE_PATH)}&per_page=1`)?.[0]?.sha;
  if (!SHA.test(sha || '')) return waits('unreadable: the newest commit on main that changed the file');
  const commit = api(`commits/${sha}`), file = commit?.files?.find?.(f => f?.filename === RELEASE_PATH);
  if (commit?.sha !== sha || !file) return waits(`unreadable: what ${short(sha)} did to the file`);
  if (file.sha !== blobSha(text)) return waits(`this run has another version of the file than main (${short(sha)})`);
  const pr = Number(/\(#(\d+)\)\s*$/.exec(String(commit.commit?.message || '').split('\n')[0])?.[1]);
  if (!count(pr)) return refused(`${short(sha)}, which set the file, names no pull request`);
  const pull = M.readPull(repo, pr, run), at = Date.parse(pull?.merged_at || '');
  if (!pull) return waits(`unreadable: pull request ${pr}, which set the file`);
  if (pull.number !== pr || pull.merged !== true || pull.merge_commit_sha !== sha || pull.base?.ref !== 'main' || !(at <= now)) return refused(`pull request ${pr} is not the merge that set the file (${short(sha)})`);
  const by = H.actorOf(pull.merged_by?.login, H.historyConfig(rules));
  if (!by) return waits(`unreadable: who merged pull request ${pr}`);
  if (!['hand', 'person'].includes(by.kind)) return refused(`pull request ${pr} was merged by ${by.login} (${by.kind}), not by a session or a person`);
  const until = at + MAX_AGE_DAYS * 864e5;
  if (now > until) return refused(`the decision (pull request ${pr}) is older than ${MAX_AGE_DAYS} days`);
  return { status: 'check', sha, pr, by, at: iso(at), until: iso(until) };
}

// Before the verifier's reads. status: none, unreadable, refused, waits, or check (read the facts).
export function planRelease({ text, history, doc, repo, run, now, rules, paused = null }) {
  const { ok, why: bad, entry } = parseRelease(text);
  if (!ok) return { status: 'unreadable', why: bad };
  if (!entry) return { status: 'none' };
  const out = o => ({ item: entry.item, pr: entry.pr, ...o, ...(o.why && { why: cut(o.why) }) });
  if (paused) return out({ status: 'waits', why: 'the lane is paused' });
  if (!history || !doc || history.errors.length) return out({ status: 'waits', why: 'unreadable: the history' });
  const refused = why => out({ status: 'refused', why }), why = mismatch(entry, history, doc);
  if (why) return refused(why);
  const { item } = history.items.get(entry.item), drill = item.attempts.at(-1)?.drill === true, klass = identityOf(entry.item, item, doc).class;
  const { digest, other, back, why: odd } = versionsOf(entry, doc.items[entry.item], drill);
  if (odd) return refused(odd);
  if (entry.class !== klass && !(other && entry.class === 'replaced')) return refused(`the file says class ${entry.class}, the history has ${klass}`);
  const decision = readDecision(text, { repo, run, now, rules });
  if (decision.status !== 'check') return out(decision);
  const revert = item.rollback.revert_pr;
  if (revert) {
    const p = M.readPull(repo, revert, run), at = p?.merged_at;
    if (p?.state !== 'closed' || !(at === null || Date.parse(at) <= now)) return out({ status: 'waits', until: decision.until, why: `${p?.state === 'open' ? 'still open' : 'unreadable'}: its revert, pull request ${revert}` });
    if (at && !back && Date.parse(at) >= Date.parse(decision.at)) return refused(`its revert, pull request ${revert}, was merged after the decision`);
  }
  return out({ status: 'check', until: decision.until, entry, decision, attempt: attemptCount(item), drill, back, digest, merged: item.rollback.at });
}

// ── the facts of the app now ──
// Not applicable is enough only where the app has nothing of the kind: never for applied and image.
const NONE = 'the app has no check of its own', words = f => `${f.fact}: ${f.result} (${f.detail})`;
export const blocks = (f, entry) => f.result !== 'pass' && !(f.result === 'not-applicable' && !['applied', 'image'].includes(f.fact) && (f.fact !== 'app-check' || entry.app_check === 'none'));

// ctx: what the verifier hands its own judge(), which excuses what was broken before the merge. Here
// every failure counts as new (since 1970); one that needs a second read waits.
export async function releaseFacts({ entry, decision, merged, digest }, ctx) {
  const facts = [], say = (fact, result, detail) => { facts.push({ fact, result, detail }); };
  let files = ctx.filesOf(entry.merge_commit), own = null;
  const ce = files && L.clusterEffect(files, ctx.rules), notes = [], images = ce?.own_images ?? [];
  // our own image reaches the cluster by its pin, which the verifier finds
  if (ce?.effect === 'delayed') {
    own = await V.judge({ merge_commit: entry.merge_commit, merged_at: merged, files, packages: [] }, ctx);
    facts.push(own.facts[0]);
    files = own.pin?.commit && ctx.filesOf(own.pin.commit);
    notes.push('our own image: the versions inside it were not checked');
    if (own.pin?.build?.state !== 'success') notes.push('its own build is not known to have succeeded, so the pin can carry an older one');
  }
  // the facts follow one pin, or the app: what they leave out is said
  if (images.length > (own ? 1 : 0)) notes.push(`it changed ${own ? 'more than one' : 'the source'} of our own images (${images.join(', ')}): ${own ? 'only the first pin found was checked' : 'not checked'}`);
  if (!files || !ctx.ks || !ctx.hr) say('applied', 'unreadable', files ? 'kustomizations or helmreleases' : `the files of ${short(entry.merge_commit)}`);
  else {
    const sc = M.settleScope({ cluster_effect: 'immediate', targets: L.clusterEffect(files, ctx.rules).targets }, ctx.ks, ctx.hr);
    const wide = L.clusterWide([...files, ...L.componentReach(files, ctx.rules).via.map(v => v.path)], ctx.rules);
    const w = V.workloadsOf(sc, ctx.ks, ctx.hr, ctx.controllers()), always = iso(0);
    const runs = { packages: own ? ctx.rules.own_images.filter(o => ce.own_images.includes(o.id)).map(o => ({ name: o.image })) : entry.runs.map(r => ({ name: r.name, to: r.version })), type: digest ? 'digest' : null }, u = V.updatedOf(runs.packages, w.workloads, w.helmreleases, ctx), ro = V.factRollout(w.workloads, ctx);
    for (const c of [...u.hits, ...u.crons]) if (same(c.tag, c.pkg.to)) c.tag = c.pkg.to;
    const im = own ? own.facts.find(f => f.fact === 'image') : V.factImage(runs, u, ro.per, ctx);
    if (own && im.result === 'not-applicable') im.result = 'pass'; // a later pin
    if (ro.noPodRan) notes.push('no pod of it runs (zero replicas)');
    if (u.charts.length && w.workloads.some(x => x.kind === 'CronJob' && !u.crons.some(c => c.w === x))) notes.push('a chart update: the runs of its CronJobs were not read');
    facts.push(V.factApplied(decision.sha, sc, ctx), V.factHelmReleases(w.helmreleases, ctx.hr, ctx), ro.fact, V.factPods(always, w.workloads, u, ctx), V.factAlerts(always, sc, wide, ctx), im);
    if (w.unread.length) say('workloads', 'unreadable', w.unread.join('; '));
    // the verifier passes an image by its containers alone
    const off = u.crons.find(c => (own ? u.hits.length && !u.hits.some(h => h.image === c.image) : V.versionMatches(c, c.pkg.to) !== true));
    if (off) say('image', 'waiting', `CronJob ${off.w.ns}/${off.w.name} names ${off.image}, not ${off.pkg.to ?? 'what its pods run'}`);
    // since the held merge, not 1970: after a revert, a Job from before the merge would count as proof
    const jobs = V.factExercised({ crons: u.crons.map(c => ({ ...c, pkg: { to: c.digest ?? V.parseImage(c.image).tag } })) }, merged, 'either', ctx);
    if (jobs) say('exercised', jobs.result, `a CronJob counts by its newest Job since the held merge: ${jobs.detail}`);
    // one read has no soak behind it: the pods must have been Ready for that long already
    const ready = w.workloads.filter(x => x.kind !== 'CronJob').flatMap(x => V.podsOf(x, ctx.pods(x.ns)?.pods?.items || []))
      .flatMap(p => (p.status?.conditions || []).filter(c => c.type === 'Ready' && c.status === 'True').map(c => Date.parse(c.lastTransitionTime)));
    const last = Math.max(...ready), known = !Number.isNaN(last), min = ctx.cfg.min_stable_seconds;
    if (ready.length) say('stable', !known ? 'unreadable' : ctx.now - last >= min * 1e3 ? 'pass' : 'waiting', known ? `its pods are Ready since ${iso(last)}, ${min} s asked for` : 'since when its pods are Ready');
    facts.push(await V.factAppCheck(sc, { merged_at: decision.at }, ctx, { at: known ? iso(Math.max(Date.parse(decision.at), last)) : null }));
    if (!facts.some(f => blocks(f, entry))) {
      const down = await V.outsideDown(sc, ctx, ctx.now, Date.parse(decision.at));
      if (down) say('outside', down.apps ? 'waiting' : 'unreadable', down.why ?? `${down.apps.length} other apps failed together at ${down.at}: something shared may be down`);
    }
  }
  const bad = facts.find(f => blocks(f, entry)), app = facts.find(f => f.fact === 'app-check');
  return { ok: !bad, why: !bad ? null : bad === app && bad.result === 'not-applicable' ? `app-check: ${NONE}, and the file does not say "app_check": "none" (${bad.detail})` : words(bad), checks: facts.map(words),
    notes: [app?.result === 'not-applicable' && `${NONE}, so the lane did not check that it answers`, app?.result === 'pass' && app.not_checked, ...notes].filter(Boolean) };
}

// ── the event ──
// at: the decision's merge, so that a revert after it is a new one (upgrade-history.mjs planHistory)
export function decideRelease(plan, facts, { repo, at, mode, write, unread = null }) {
  const { entry, decision, attempt, drill, back, digest, merged, ...rel } = plan, waits = why => ({ ...rel, status: 'waits', why });
  if (!facts) return waits(`unreadable: the facts of the app (${unread ?? 'the verifier did not finish'})`);
  if (!facts.ok) return waits(facts.why);
  if (!WRITES_IN.includes(mode)) return waits(`every fact passed; a ${mode} run does not write a release`);
  if (!write) return waits('every fact passed; a local run writes nothing');
  const event = H.makeEvent({ item_id: entry.item, type: 'resolved', from: 'escalated', to: 'done', at: decision.at, recorded_at: at, actor: decision.by, recorded_by: 'lane', attempt, ...(drill ? { drill: true } : {}), ...(back ? { class: 'taken-back' } : {}),
    reason: [`released through #${decision.pr}: ${entry.reason}`, ...facts.notes].join('; '), carrier: { repo, pr: entry.pr },
    evidence: { url: entry.evidence, merge_commit: entry.merge_commit, checks: [`runs: ${entry.runs.map(r => `${r.name} ${r.version}`).join(', ')}`, ...facts.checks] } });
  return { ...rel, status: 'ready', event, by: decision.by.kind, through: decision.pr, notes: [...facts.notes, ...(back ? ['its version stays remembered as bad'] : [])] };
}
export function settleRelease(rel, hist) {
  if (rel?.status !== 'ready') return rel;
  const { event, ...r } = rel, s = hist?.summary || {};
  if (s.written === true && hist.ctx?.doc?.events.some(e => e.id === event.id)) return { ...r, status: 'written' };
  return { ...r, status: 'waits', why: `not written: ${s.notes?.unrecorded?.find(n => n.item === event.item_id && n.type === event.type)?.why ?? (s.write === 'conflict' ? 'conflict' : s.why_not ?? s.error ?? 'the history does not confirm it')}` };
}

// The morning message's word for a held merge (night-summary.mjs holdWords), or null.
export const releaseState = (rel, held) => (rel?.status === 'unreadable' || (rel?.status === 'refused' && (rel.item === held.item || rel.pr === held.pr)) ? 'refused' : rel?.status === 'waits' && rel.item === held.item ? 'waits' : null);
// The log lines, and for each merge that holds the lane the entry to copy.
export function releaseLines(rel, held = []) {
  const at = `release: PR ${rel?.pr}`, r = { unreadable: () => `release: FILE UNREADABLE: ${rel.why}; nothing written`, refused: () => `${at} REFUSED: ${rel.why}; nothing written`,
    waits: () => `${at} NOT YET: ${rel.why}; nothing written; read again next run${rel.until ? `, until ${rel.until}` : ''}`,
    written: () => `${at} written: done, by ${rel.by} through PR ${rel.through}; ${[...rel.notes, 'it no longer holds the lane from the next run'].join('; ')}` }[rel?.status];
  return [...(r ? [r()] : []), ...held.map(({ names, ...id }) => `release: PR ${id.pr} holds the lane. To release it: runbook, "What releases the lane". Its entry: ${JSON.stringify({ ...id, runs: names.map(name => ({ name, version: '' })), reason: '', evidence: '' })}`)];
}
