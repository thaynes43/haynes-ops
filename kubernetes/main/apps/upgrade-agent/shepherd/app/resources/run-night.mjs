#!/usr/bin/env node
// run-night.mjs — the upgrade-night tick (OP512; git ships dry-run, live mode is story 752's switch).
//
// Design: OP512 comment 6193, "Lane A" and "Rollout order" step 1
// (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/512).
// Runbook: .agents/runbooks/upgrade-night-lane.md.
//
// Each tick: classify every open Renovate PR (lane-classify.mjs), evaluate for each
// lane-A candidate the gates it WOULD need tonight (expected checks, Renovate-only
// commits, per-source backup freshness, the scoped baseline health, open work orders,
// the merge window), pick the ONE PR it would merge, and record the result in the
// ConfigMap upgrade-lane-state (namespace upgrade-agent) and in the log.
//
// Every gate FAILS CLOSED: a read that errors or returns nothing parseable is a
// blocker named "unreadable: <what>", never a pass. A target is stateless only on
// positive evidence. data.pause on upgrade-lane-state stops selection and routine PR
// writes while verification and attributable rollback from durable history carry on.
//
// STORY 551 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/551),
// facts, not clocks (Tom's ruling Q-548-04): the settle gate (night-merge.mjs
// settleVerdict) blocks a candidate with an immediate cluster effect while main has a change
// Flux has not applied that reaches its target, its dependsOn chain or a cluster-wide part
// (F1), while its target has not applied the source revision or is not settled (F2), or
// while a cluster-wide part is mid-change (F3). The merge step and a live merge call re-read
// it, and add F4 (no shepherd Job that can merge running).
//
// OP550 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/550):
// a critical alert blocks only when it belongs to the target (R5, alertGate); checks are
// stale when main changed one of the PR's files after them (R7, gh api GET of main's
// commits per file); a shared component maps to the Kustomizations that include it (R8,
// in lane-classify.mjs); ceph-csi is lane B by rule (R10, upgrade-rules.json).
//
// MODES (story 752, https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/752).
// UPGRADE_NIGHT_MODE is "dryrun" (what git ships) or "live"; anything else, or an
// UPGRADE_NIGHT_LIVE_CLASSES naming a class that does not exist, is refused before any
// read. OP1236 keeps the broad class comparison for dry-run. An ordinary live merge
// requires the stateless-leaf class alone and an explicit PR, head and night. The merge step
// and the change lock live in night-merge.mjs.
//
// DRY-RUN GUARANTEE. In dry-run nothing reaches the merge call: night-merge.mjs's
// callMerge() throws unless its mode is live, and laneMergeStep() calls it only in live
// mode. Every read goes through runReadOnly() (gh pr list/view, gh api GET, kubectl get).
// The cluster writes are writeLaneState() here (server-side apply of ConfigMap
// upgrade-agent/upgrade-lane-state; data.retry_ledger and, story 553, data.verify under their
// own field managers) and,
// in night-merge.mjs, the take and release of ConfigMap upgrade-agent/upgrade-change-lock
// (create, or replace at a resourceVersion). Since story 549 the GitHub writes, in both
// modes, are the lane's own record comment on each open Renovate PR and Renovate's retry
// box on at most night.retry.per_tick PRs, all through night-merge.mjs ghWrite() and never
// a merge. Every write runs only with --write-state (the CronJob passes it; a local run
// does not). The minted GitHub token can merge (contents and pull_requests write, checks
// read: Tom's ruling Q-548-02), so the guarantee rests on dry-run never reaching the merge
// call, not on the token; each tick logs the token's permission names, never the token.
// scripts/upgrade-agent/lane-night-dryrun-selftest.mjs, lane-merge-step-selftest.mjs and
// lane-pr-records-selftest.mjs check this.
//
// STORY 549 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/549):
// after the merge step, the PR-write phase ticks Renovate's retry box on a stalled PR (the
// facts read at the write, once per head, 2 per PR in 7 days, 1 per tick) and writes or
// edits one record comment per open Renovate PR, mirrored from the records this tick
// writes to upgrade-lane-state. summary.pr_records, summary.retry and summary.github_writes
// say what it did.
//
// STORY 593 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/593):
// after the merge step, upgrade-history.mjs appends this
// tick's events to the history, ConfigMap upgrade-agent/upgrade-ledger: an item first seen,
// a new state, lane or class, a close, a merge by someone else, and once, with no marker,
// the backfill of the last 30 days of merges with its count compared against GitHub. Its
// own field manager, at the resourceVersion it read; a failure is logged and lands in
// summary.history, and changes no verdict and no other write. A PR that left the open list
// with a terminal event gets its record's terminal field after the open-PR records, with
// its own stop and halt. The module is loaded inside the guarded step: one that does not
// load is an ERROR line, and the tick goes on. OP1236 reserves an ordinary live
// attempt in the same history before the merge call.
//
// STORY 553 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/553):
// before selection and before the history write, night-verify.mjs judges, read-only, each
// merged update the history holds in merged_unverified or awaiting_pin: verified, failed,
// not-yet, cannot-tell or replaced, fact by fact, with the other changes on main since the merge. In
// dry-run it practises on merges the lane did not make; those verdicts go to data.verify and
// data.verify_table on upgrade-lane-state and never to the history. A verdict on the lane's
// own merge becomes history events only with night.verify.write_history_events (git ships
// false). Loaded inside a guarded step like the history; it changes no verdict, no lock and
// no other write.
//
// STORY 554 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/554):
// night-claim.mjs computes the regression signature with the coordination library and
// checks upgrade-remediation-state. Story 753 retries owed live work from the history and
// uses the same claim on later ticks. The lane stops when triage holds it. Dry-run and
// practice verdicts read only (summary.claims). At the
// end of each tick night-summary.mjs composes the morning summary from what the tick holds (no
// read of its own) and the tick writes it to data.morning (field manager upgrade-night-summary)
// and a delivery copy, morning_* keys only, to ConfigMap upgrade-orphan-report, which the health
// gate's 06:30 CronJob sends at Pushover priority -1.
//
// OP1544 (https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1544):
// every tick ends with one JSON evidence line on stderr (tickEvidence(), schema
// haynes.upgrade-night-tick/v1), built from the summary alone, scrubbed and capped, so each
// tick of a night stays in the log, not only the last one in the state.
// summary.github_writes_by_kind splits summary.github_writes into records, retries, mirrors
// (story 593's terminal record edits, which now have a log line too) and rollback. In dry-run,
// pilotShadow() asks of every lane-A PR, read-only, what the live pilot would answer with that
// PR pinned (summary.pilot_shadow); dry-run's would_merge reports that rule, and the broad class
// comparison moves to would_merge_broad. Live mode runs no shadow and decides as before.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from './lane-classify.mjs';
import * as M from './night-merge.mjs';

const MODES = ['dryrun', 'live'];
const MODE = process.env.UPGRADE_NIGHT_MODE || 'dryrun';
const LIVE = M.parseLiveClasses(process.env.UPGRADE_NIGHT_LIVE_CLASSES);
const DRILL = process.env.UPGRADE_NIGHT_REVERT_DRILL_PR || '';
const PILOT = M.pilotPin(process.env.UPGRADE_NIGHT_PILOT_PR, process.env.UPGRADE_NIGHT_PILOT_HEAD);
const PILOT_NIGHT = process.env.UPGRADE_NIGHT_PILOT_NIGHT || '';
if (!MODES.includes(MODE) || LIVE.unknown.length) {
  // REFUSAL before any read: a mistyped switch must not run as something else.
  const what = !MODES.includes(MODE) ? `UPGRADE_NIGHT_MODE=${MODE} (only dryrun or live)` : `UPGRADE_NIGHT_LIVE_CLASSES names unknown classes ${LIVE.unknown.join(', ')} (known: ${[...M.LANE_A_CLASSES, M.PILOT_CLASS].join(', ')})`;
  console.error(`upgrade-night: REFUSED: ${what}; nothing was read or changed.`);
  process.exit(3);
}
// UPGRADE_NIGHT_NOW pins the clock for a local read-only run. Live mode never runs on it,
// and neither does a run that writes (--write-state): a lock taken at a pinned future time
// would carry that time's expiry and could block live ticks and hand runs until then.
if (process.env.UPGRADE_NIGHT_NOW && (MODE === 'live' || process.argv.includes('--write-state'))) {
  console.error(`upgrade-night: REFUSED: UPGRADE_NIGHT_NOW is set (a test clock) ${MODE === 'live' ? 'in live mode' : 'with --write-state'}; nothing was read or changed.`);
  process.exit(3);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.env.UPGRADE_AGENT_REPO || 'thaynes43/haynes-ops';
const PROM = process.env.PROMETHEUS_URL || 'http://kube-prometheus-stack-prometheus.observability.svc.cluster.local:9090';
const WRITE_STATE = process.argv.includes('--write-state');
const STATE = { name: 'upgrade-lane-state', namespace: 'upgrade-agent' };
const MAX_STATE_BYTES = 768 * 1024; // the API server caps an object at ~1 MiB; keep headroom
const log = (...a) => console.error(new Date().toISOString(), ...a);

// gh reads the installation token minted by the initContainer. Never logged.
const childEnv = { ...process.env };
const tokenFile = process.env.GH_TOKEN_FILE || '/creds/gh_token';
if (existsSync(tokenFile)) childEnv.GH_TOKEN = readFileSync(tokenFile, 'utf8').trim();
// The permission JSON the initContainer sent to GitHub with the mint (names and levels
// only; GitHub mints exactly those or refuses). Unreadable = cannot merge.
const permFile = process.env.GH_TOKEN_PERMISSIONS_FILE || '/creds/gh_token_permissions';
const tokenPerms = () => M.tokenPermissions(existsSync(permFile) ? readFileSync(permFile, 'utf8') : null);
const run = (cmd, argv, o = {}) => L.runReadOnly(cmd, argv, { env: childEnv, ...o });
// null = unreadable (the command failed, or the output is not a list). Never [] on error.
const kgetBy = runner => args => {
  const out = runner('kubectl', ['get', ...args, '-o', 'json'], { allowFail: true });
  try { const j = out ? JSON.parse(out) : null; return Array.isArray(j?.items) ? j : null; } catch { return null; }
};
const kget = kgetBy(run);

async function httpGetJson(url, timeoutMs = 15000) {
  try {
    const r = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// ── time ─────────────────────────────────────────────────────────────────────
const zoneFormats = new Map();
function zoned(ms, tz) {
  if (!zoneFormats.has(tz)) zoneFormats.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }));
  return Object.fromEntries(zoneFormats.get(tz).formatToParts(new Date(ms)).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
}
export function inWindow(now, tz, first, last) {
  const z = zoned(now, tz);
  const mins = z.hour * 60 + z.minute;
  const toM = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  return { local: `${String(z.hour).padStart(2, '0')}:${String(z.minute).padStart(2, '0')}`, open: mins >= toM(first) && mins <= toM(last) };
}

// The shortest gap between two runs of a cron schedule (5 fields, or 6 with seconds
// first as CNPG writes them; @hourly/@daily/@weekly/@monthly). The gap is the same in
// any fixed-offset zone, which is all the freshness rule needs. null = cannot parse.
export function cronPeriodMs(expr) {
  const alias = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *' };
  let f = String(alias[String(expr).trim()] ?? expr ?? '').trim().split(/\s+/);
  if (f.length === 6) f = f.slice(1);
  if (f.length !== 5) return null;
  const field = (s, lo, hi) => {
    const set = new Set();
    for (const part of s.split(',')) {
      const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
      if (!m) return null;
      const a = m[1] === '*' ? lo : Number(m[1]);
      const b = m[1] === '*' ? hi : m[2] !== undefined ? Number(m[2]) : m[3] ? hi : a;
      for (let v = a; v <= b; v += Number(m[3] || 1)) set.add(v === 7 && hi === 7 ? 0 : v);
    }
    return set;
  };
  const [mi, ho, dom, mo, dow] = f.map((s, i) => field(s, ...[[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]][i]));
  if (![mi, ho, dom, mo, dow].every(Boolean)) return null;
  const domAny = f[2] === '*', dowAny = f[4] === '*';
  const fires = [];
  for (let t = Date.UTC(2026, 0, 4), end = t + 35 * 86400e3; t < end && fires.length < 400; t += 60e3) {
    const d = new Date(t);
    const dayOk = domAny || dowAny ? (dom.has(d.getUTCDate()) && dow.has(d.getUTCDay())) : (dom.has(d.getUTCDate()) || dow.has(d.getUTCDay()));
    if (mi.has(d.getUTCMinutes()) && ho.has(d.getUTCHours()) && mo.has(d.getUTCMonth() + 1) && dayOk) fires.push(t);
  }
  if (fires.length < 2) return null;
  return Math.min(...fires.slice(1).map((t, i) => t - fires[i]));
}

// Story 755: numeric cron, with seconds first for CNPG. A bare schedule uses the
// candidate zones retained by sourceDue when the controller's next/last timestamp
// corroborates them. VolSync TZ=/CRON_TZ= overrides those candidates; CNPG v1
// rejects prefixes. Unknown syntax, zone or inconsistent anchor fails closed.
export function backupCron(expr, seconds, timezone) {
  const aliases = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' };
  let text = String(expr ?? '').trim(), tz = timezone;
  const prefix = /^(?:CRON_TZ|TZ)=([^ ]+)\s+(.+)$/.exec(text);
  if (prefix && seconds) return null; // CNPG's robfig v1.2.0 has no per-expression zone prefix.
  if (prefix) { tz = prefix[1]; text = prefix[2]; }
  let f = (aliases[text] || text).split(/\s+/);
  if (aliases[text] || !seconds) f = ['0', ...f];
  if (f.length !== 6) return null;
  const limits = [[0, 59], [0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  const sets = f.map((field, i) => {
    const [lo, hi] = limits[i], values = new Set();
    for (const part of field.split(',')) {
      const m = /^(\*|\?|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
      if (!m) return null;
      const wildcard = m[1] === '*' || m[1] === '?';
      if (wildcard && m[2]) return null;
      const step = Number(m[3] || 1), first = wildcard ? lo : Number(m[1]);
      const last = wildcard ? hi : m[2] !== undefined ? Number(m[2]) : m[3] ? hi : first;
      if (step < 1 || step > hi - lo + 1 || first < lo || last > hi || first > last) return null;
      for (let n = first; n <= last; n += step) values.add(n);
    }
    return values;
  });
  if (sets.some(x => !x?.size)) return null;
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }); } catch { return null; }
  const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const matchesMinute = t => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
    const day = sets[3].has(Number(p.day)), week = sets[5].has(dow[p.weekday]);
    // VolSync 0.14 uses robfig v3.0.1 (step > 1 clears starBit); CNPG
    // 1.30 uses v1.2.0 (it retains starBit). A comma list ORs each part's bit.
    const star = field => field.split(',').some(part => { const m = /^(?:\*|\?)(?:\/(\d+))?$/.exec(part); return m && (seconds || Number(m[1] || 1) === 1); });
    const dayOk = star(f[3]) || star(f[5]) ? day && week : day || week;
    return sets[1].has(Number(p.minute)) && sets[2].has(Number(p.hour)) && sets[4].has(Number(p.month)) && dayOk;
  };
  const matches = t => Number.isFinite(t) && t % 1000 === 0 && sets[0].has(new Date(t).getUTCSeconds()) && matchesMinute(t);
  const latest = (from, end) => {
    // Only search the freshness interval plus this window (bounded to at most 48h).
    if (!Number.isFinite(from) || !Number.isFinite(end) || end < from || end - from > 48 * 3600e3) return null;
    const secs = [...sets[0]].sort((a, b) => b - a);
    for (let minute = Math.floor(end / 60e3) * 60e3; minute + 59999 >= from; minute -= 60e3) {
      if (!matchesMinute(minute)) continue;
      for (const sec of secs) { const t = minute + sec * 1000; if (t >= from && t <= end) return t; }
    }
    return null;
  };
  return { timezone: tz, matches, latest };
}

// Same local calendar day as inWindow; last is inclusive of its whole minute.
export function backupWindow(now, night) {
  const tz = night.timezone, z = zoned(now, tz), date = p => `${p.year}-${p.month}-${p.day}`;
  const minuteOf = p => `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  let start = null, end = null;
  for (let t = Math.floor(now / 60e3) * 60e3 - 24 * 3600e3; t <= now + 24 * 3600e3; t += 60e3) {
    const p = zoned(t, tz);
    if (date(p) !== date(z)) continue;
    if (minuteOf(p) === night.merge_window_local.first && start === null) start = t;
    if (minuteOf(p) === night.merge_window_local.last) end = t + 59999;
  }
  return { start, end, timezone: tz };
}
function sourceDue(expr, seconds, anchor, now, maxAgeMs, window) {
  const laneZone = window?.timezone || 'America/New_York';
  const explicit = /^(?:CRON_TZ|TZ)=/.test(String(expr ?? '').trim());
  const zones = explicit ? [laneZone] : [...new Set([laneZone, 'UTC'])];
  const candidates = zones.map(tz => backupCron(expr, seconds, tz)).filter(cron => cron?.matches(anchor));
  if (!candidates.length) return { unreadable: `schedule ${JSON.stringify(expr ?? null)} or its time zone (scheduled timestamp does not corroborate ${explicit ? 'its explicit zone' : zones.join(' or ')})` };
  if (window && (!Number.isFinite(window.start) || !Number.isFinite(window.end))) return { unreadable: 'the merge window end in its time zone' };
  const end = Math.max(now, window?.end ?? now);
  // One anchor can match both zones without their later (or earlier) runs agreeing.
  // Cover the latest required run over every candidate that the anchor leaves open.
  const runs = candidates.map(cron => {
    const latest = cron.latest(now - maxAgeMs, end);
    return { due: latest ?? anchor, inWindow: latest !== null && !!window && latest >= window.start && latest <= window.end, timezone: cron.timezone };
  });
  const latest = runs.reduce((a, b) => b.due > a.due ? b : a);
  return { ...latest, inWindow: runs.some(r => r.inWindow), uncertainZones: new Set(runs.map(r => r.due)).size > 1 ? candidates.map(cron => cron.timezone) : [] };
}
function backupBlocker(name, d, why) {
  if (d.unreadable) return `unreadable: backup schedule for ${name}: ${d.unreadable}`;
  const uncertainty = d.uncertainZones?.length ? ` (time zone not certain: ${d.uncertainZones.join(' or ')})` : '';
  if (d.inWindow) return `backup-due-in-window: ${name} runs at ${new Intl.DateTimeFormat('en-GB', { timeZone: d.timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(d.due))} ${d.timezone}${uncertainty} (${new Date(d.due).toISOString()}): ${why}`;
  return `backup not fresh: ${name}${uncertainty} (${why})`;
}

// Per source: pass only on the required scheduled run, including any later run in
// tonight's merge window. Never use the previous night's success to cross that run.
export function volsyncFresh(rs, now, maxAgeMs, window = null) {
  const name = `${rs.metadata.namespace}/${rs.metadata.name}`;
  const next = Date.parse(rs.status?.nextSyncTime || ''), last = Date.parse(rs.status?.lastSyncTime || '');
  const d = sourceDue(rs.spec?.trigger?.schedule, false, next, now, maxAgeMs, window);
  const result = rs.status?.latestMoverStatus?.result || null;
  const pass = !d.unreadable && result === 'Successful' && Number.isFinite(last) && last >= d.due && last <= now && now - last <= maxAgeMs;
  const why = d.unreadable || (pass ? 'fresh' : result !== 'Successful' ? `last result ${result}` : !Number.isFinite(last) ? 'no lastSyncTime' : last > now ? 'lastSyncTime is in the future' : last < d.due ? `no sync since the run due ${new Date(d.due).toISOString()}` : `last sync older than ${maxAgeMs / 3600e3}h`);
  return { kind: 'volsync', name, due: Number.isFinite(d.due) ? new Date(d.due).toISOString() : null, last: rs.status?.lastSyncTime || null, result, pass, why, ...(!pass ? { blocker: backupBlocker(name, d, why) } : {}) };
}
// CNPG instance startedAt/stoppedAt can be local time stamped Z. Use the server's
// creationTimestamp and completed phase. Require the ScheduledBackup to have advanced
// past the due run, and its own Backup (CNPG's label or ScheduledBackup owner reference).
export function cnpgFresh(cluster, schedules, backups, now, maxAgeMs, window = null) {
  const [ns, cname] = cluster.split('/');
  const sb = schedules.filter(s => s.metadata.namespace === ns && s.spec?.cluster?.name === cname && !s.spec?.suspend);
  if (!sb.length) return { kind: 'cnpg', name: cluster, pass: false, why: 'no active ScheduledBackup', blocker: `unreadable: backup schedule for ${cluster}: no active ScheduledBackup` };
  const sources = sb.map(s => {
    const name = `${ns}/${s.metadata.name}`, scheduled = Date.parse(s.status?.lastScheduleTime || '');
    const d = sourceDue(s.spec?.schedule, true, scheduled, now, maxAgeMs, window);
    const own = b => b.metadata?.labels?.['cnpg.io/scheduled-backup'] === s.metadata.name || (b.metadata?.ownerReferences || []).some(r => r.kind === 'ScheduledBackup' && r.name === s.metadata.name && (!s.metadata.uid || r.uid === s.metadata.uid));
    const done = backups.filter(b => b.metadata.namespace === ns && b.spec?.cluster?.name === cname && b.status?.phase === 'completed' && own(b))
      .map(b => Date.parse(b.metadata.creationTimestamp || '')).filter(t => Number.isFinite(t) && t <= now);
    const last = done.length ? Math.max(...done) : NaN;
    const pass = !d.unreadable && scheduled <= now && scheduled >= d.due && Number.isFinite(last) && last >= d.due && now - last <= maxAgeMs;
    const why = d.unreadable || (pass ? 'fresh' : !Number.isFinite(last) ? 'no completed Backup belonging to this ScheduledBackup' : scheduled < d.due || last < d.due ? `no completed scheduled run since ${new Date(d.due).toISOString()}` : `newest Backup older than ${maxAgeMs / 3600e3}h`);
    return { kind: 'cnpg', name, due: Number.isFinite(d.due) ? new Date(d.due).toISOString() : null, last: Number.isFinite(last) ? new Date(last).toISOString() : null, result: Number.isFinite(last) ? 'completed' : null, pass, why, ...(!pass ? { blocker: backupBlocker(name, d, why) } : {}) };
  });
  const failed = sources.find(s => !s.pass);
  return { kind: 'cnpg', name: cluster, sources, pass: !failed, why: failed?.why || 'fresh', ...(failed ? { blocker: failed.blocker } : {}) };
}

// ── Flux objects for a target ───────────────────────────────────────────────
// The target's Flux scope lives in lane-classify.mjs (story 551: the settle gate in
// night-merge.mjs reuses it); re-exported here for the tick and its selftest.
const ksId = L.ksId;
export const kustomizationsFor = L.kustomizationsFor;
const isNotReady = L.isNotReady;
export const fluxScope = L.fluxScope;

// ── critical alerts scoped to the target's workloads (R5, OP550) ─────────────────
// upgrade-rules.json alert_scope says what blocks. These helpers resolve the subject an
// alert names to the Kustomization that applied it, from objects the tick already reads
// (pods, Jobs and CronJobs of the namespace, every Kustomization and HelmRelease). null
// means "cannot tell", which blocks.
const lbls = o => o?.metadata?.labels || {};
// An object's Kustomization: its own Flux labels, else the HelmRelease that rendered it
// (helm.toolkit.fluxcd.io/name, else app.kubernetes.io/instance) and that HelmRelease's
// Flux labels.
export function ownerKs(o, hr) {
  if (!o) return null;
  const l = lbls(o);
  if (l['kustomize.toolkit.fluxcd.io/name']) return `${l['kustomize.toolkit.fluxcd.io/namespace'] || o.metadata.namespace}/${l['kustomize.toolkit.fluxcd.io/name']}`;
  const name = l['helm.toolkit.fluxcd.io/name'] || l['app.kubernetes.io/instance'];
  const ns = l['helm.toolkit.fluxcd.io/namespace'] || o.metadata?.namespace;
  const h = name ? (hr?.items || []).find(x => x.metadata?.name === name && x.metadata?.namespace === ns) : null;
  const hl = lbls(h);
  return hl['kustomize.toolkit.fluxcd.io/name'] ? `${hl['kustomize.toolkit.fluxcd.io/namespace'] || ns}/${hl['kustomize.toolkit.fluxcd.io/name']}` : null;
}
const byName = (list, n) => (list?.items || []).find(x => x.metadata?.name === n) || null;
// A pod's Kustomization: its labels, else up its owner chain (Job, then CronJob).
function podOwner(p, f, hr) {
  const own = ownerKs(p, hr);
  if (own) return own;
  const ref = (p.metadata?.ownerReferences || []).find(r => r.kind === 'Job');
  return ref ? jobOwner(ref.name, f, hr) : null;
}
function jobOwner(name, f, hr) {
  if (!f.jobs) return null; // Jobs unreadable: cannot tell (fail closed)
  const j = byName(f.jobs, name);
  if (j) {
    const own = ownerKs(j, hr);
    if (own) return own;
    const ref = (j.metadata?.ownerReferences || []).find(r => r.kind === 'CronJob');
    return ref ? ownerKs(byName(f.cronjobs, ref.name), hr) : null;
  }
  const pods = (f.pods?.items || []).filter(p => [lbls(p)['batch.kubernetes.io/job-name'], lbls(p)['job-name']].includes(name));
  if (pods.length) return ownersOf(pods.map(p => ownerKs(p, hr)));
  // a Job the history limit already removed: CronJob Jobs are named <cronjob>-<minutes>
  const m = /^(.+)-\d{6,}$/.exec(name);
  return m ? ownerKs(byName(f.cronjobs, m[1]), hr) : null;
}
// One owner, or null when the candidates disagree or any is unknown.
const ownersOf = list => (list.length && list.every(x => x && x === list[0]) ? list[0] : null);
const isScraper = (p, scope) => (scope.scraper_pod_app_names || []).includes(lbls(p)['app.kubernetes.io/name']);
// The first workload label present names the subject. Returns
// { by: 'label=value' | null, owner: '<ns>/<ks>' | null }; by null = names no workload.
export function alertSubject(metric, f, ks, hr, scope) {
  const fo = scope.flux_object || {};
  const kind = metric[fo.kind_label], fname = metric[fo.name_label];
  const ns = metric.namespace || metric[fo.namespace_label];
  if (!metric.namespace && kind && fname && (fo.kinds || []).includes(kind)) {
    if (kind === 'Kustomization') return { by: `Kustomization ${ns}/${fname}`, owner: (ks?.items || []).some(k => k.metadata.namespace === ns && k.metadata.name === fname) ? `${ns}/${fname}` : null };
    return { by: `HelmRelease ${ns}/${fname}`, owner: ownerKs((hr?.items || []).find(h => h.metadata.namespace === ns && h.metadata.name === fname) || null, hr) };
  }
  for (const key of scope.subject_labels || []) {
    const v = metric[key];
    if (!v) continue;
    const by = `${key}=${v}`;
    if (key === 'job_name') return { by, owner: jobOwner(v, f, hr) };
    if (key === 'cronjob') return { by, owner: ownerKs(byName(f.cronjobs, v), hr) };
    if (key === 'pod') {
      const p = byName(f.pods, v);
      if (p && isScraper(p, scope)) continue; // the exporter's own pod: not the subject
      return { by, owner: p ? podOwner(p, f, hr) : null };
    }
    if (['deployment', 'statefulset', 'daemonset'].includes(key)) {
      const kindOf = { deployment: 'ReplicaSet', statefulset: 'StatefulSet', daemonset: 'DaemonSet' }[key];
      const pods = (f.pods?.items || []).filter(p => (p.metadata?.ownerReferences || []).some(r => r.kind === kindOf && (key === 'deployment' ? r.name === `${v}-${lbls(p)['pod-template-hash']}` : r.name === v)));
      return { by, owner: pods.length ? ownersOf(pods.map(p => podOwner(p, f, hr))) : null };
    }
    if (key === 'persistentvolumeclaim') {
      const pods = (f.pods?.items || []).filter(p => (p.spec?.volumes || []).some(x => x.persistentVolumeClaim?.claimName === v));
      return { by, owner: pods.length ? ownersOf(pods.map(p => podOwner(p, f, hr))) : null };
    }
    // app-style labels: pods carrying that name or instance
    const pods = (f.pods?.items || []).filter(p => [lbls(p)['app.kubernetes.io/name'], lbls(p)['app.kubernetes.io/instance'], lbls(p).app].includes(v));
    return { by, owner: pods.length ? ownersOf(pods.map(p => podOwner(p, f, hr))) : null };
  }
  return { by: null, owner: null };
}
// The alert gate for one target. alerts = ALERTS metrics; scope = fluxScope(); facts(ns)
// = { pods, cronjobs, jobs } of a namespace. Returns { blockers[], unrelated[], cluster[] }.
export function alertGate(alerts, scope, clusterWideIds, facts, ks, hr, alertScope) {
  const out = { blockers: [], unrelated: [], cluster: [] };
  const chain = new Set(scope.chain);
  // the namespaces of the dependsOn chain (each Kustomization's own and its targetNamespace):
  // an alert there blocks when it traces to a chain Kustomization (a Flux failure of volsync,
  // say); anything else there is listed, never a namespace fallback (as before R5)
  const chainNs = new Set();
  for (const id of scope.chain) {
    const [n, nm] = id.split('/');
    chainNs.add(n);
    const k = (ks?.items || []).find(x => x.metadata?.namespace === n && x.metadata?.name === nm);
    if (k?.spec?.targetNamespace) chainNs.add(k.spec.targetNamespace);
  }
  // a Flux alert names a chain Kustomization by its id even when the tick lists no such object
  const fo = alertScope.flux_object || {};
  const withChainFlux = (s, m) => {
    const id = !m.namespace && m[fo.kind_label] === 'Kustomization' && m[fo.name_label] ? `${m[fo.namespace_label]}/${m[fo.name_label]}` : null;
    return !s.owner && id && chain.has(id) ? { ...s, owner: id } : s;
  };
  for (const m of alerts) {
    const name = m.alertname || '(unnamed)';
    const nss = [m.namespace, m[fo.namespace_label]].filter(Boolean);
    if (!nss.length) {
      if (clusterWideIds.length) out.blockers.push(`critical alert ${name} has no namespace label and the target is cluster-wide (${clusterWideIds.join(', ')})`);
      else out.cluster.push(`${name}: no namespace label; the target is not cluster-wide`);
      continue;
    }
    const ns = nss.find(n => scope.namespaces.includes(n));
    if (!ns) {
      const dep = nss.find(n => chainNs.has(n));
      if (!dep) continue;
      const f = facts(dep);
      const d = withChainFlux(alertSubject(m, f, ks, hr, alertScope), m);
      if (d.owner && chain.has(d.owner)) out.blockers.push(`critical alert firing in ${dep}: ${name} (${d.by}) belongs to ${d.owner}, in the target's dependsOn chain`);
      // a workload the tick could not look up because a read failed: fail closed
      else if (!d.owner && d.by && (!f.pods || !f.cronjobs || !f.jobs)) out.blockers.push(`unreadable: pods, Jobs or CronJobs in ${dep} (a dependency's namespace), so ${name} (${d.by}) cannot be traced`);
      else out.unrelated.push(`${name} (${d.by || 'no workload'}) in ${dep}, a dependency's namespace: ${d.owner ? `belongs to ${d.owner}` : 'not traced'}, outside the dependsOn chain`);
      continue;
    }
    const s = withChainFlux(alertSubject(m, facts(ns), ks, hr, alertScope), m);
    if (!s.by) out.blockers.push(`critical alert firing in ${ns}: ${name} names no workload (namespace fallback)`);
    else if (!s.owner) out.blockers.push(`critical alert firing in ${ns}: ${name} (${s.by}) cannot be traced to a Kustomization (fail closed)`);
    else if (chain.has(s.owner)) out.blockers.push(`critical alert firing in ${ns}: ${name} (${s.by}) belongs to ${s.owner}, the target or its dependsOn chain`);
    else out.unrelated.push(`${name} (${s.by}) belongs to ${s.owner}, not to the target`);
  }
  return out;
}

// ── durable state for a target: stateless only on positive evidence ─────────────
const mountsPvc = spec => (spec?.volumes || []).filter(v => v.persistentVolumeClaim || v.ephemeral).map(v => v.persistentVolumeClaim?.claimName || `${v.name} (ephemeral)`);
export function stateEvidence(k, hr, rs, pods, cronjobs, controllers, pvcs) {
  const ns = k.spec?.targetNamespace || k.metadata.namespace;
  const lbl = o => o.metadata?.labels || {};
  const fluxOwned = o => lbl(o)['kustomize.toolkit.fluxcd.io/name'] === k.metadata.name && lbl(o)['kustomize.toolkit.fluxcd.io/namespace'] === k.metadata.namespace;
  const app = k.spec?.postBuild?.substitute?.APP || k.metadata.name;
  const hrNames = new Set((hr?.items || []).filter(fluxOwned).flatMap(h => [h.metadata.name, h.spec?.releaseName || (h.spec?.targetNamespace ? `${h.spec.targetNamespace}-${h.metadata.name}` : h.metadata.name)]));
  const owned = o => o.metadata.namespace === ns && (fluxOwned(o) || hrNames.has(lbl(o)['app.kubernetes.io/instance']) || [app, k.metadata.name].includes(lbl(o)['app.kubernetes.io/name']));
  const evidence = [];
  if (Object.keys(k.spec?.postBuild?.substitute || {}).some(x => x.startsWith('VOLSYNC_'))) evidence.push('VOLSYNC_* substitutions');
  if ((k.spec?.dependsOn || []).some(d => d.name === 'volsync')) evidence.push('dependsOn volsync');
  if ((k.spec?.components || []).some(c => /volsync/.test(c))) evidence.push('volsync component');
  for (const p of (pods?.items || []).filter(owned)) for (const c of mountsPvc(p.spec)) evidence.push(`pod ${p.metadata.name} mounts ${c}`);
  for (const j of (cronjobs?.items || []).filter(owned)) for (const c of mountsPvc(j.spec?.jobTemplate?.spec?.template?.spec)) evidence.push(`cronjob ${j.metadata.name} mounts ${c}`);
  const scope = { own: [ksId(k)], own_hr: (hr?.items || []).filter(fluxOwned).map(h => `${h.metadata.namespace}/${h.metadata.name}`) };
  const ws = M.scopeControllers(scope, { items: [k] }, hr, controllers);
  for (const [kind, plural] of Object.entries(M.CONTROLLERS)) for (const o of (controllers?.[plural]?.items || []).filter(owned))
    if (!ws.some(w => w.kind === kind && w.ns === ns && w.name === o.metadata.name)) ws.push({ kind, ns, name: o.metadata.name });
  const claimNames = new Set();
  const templates = [];
  for (const w of ws) {
    const o = (controllers?.[M.CONTROLLERS[w.kind]]?.items || []).find(x => x.metadata?.namespace === w.ns && x.metadata?.name === w.name);
    if (!o || w.ns !== ns || !['Deployment', 'StatefulSet'].includes(w.kind)) continue;
    for (const c of mountsPvc(o.spec?.template?.spec)) { evidence.push(`${w.kind} ${w.name} mounts ${c}`); claimNames.add(c); }
    for (const c of o.spec?.volumeClaimTemplates || []) { evidence.push(`${w.kind} ${w.name} volumeClaimTemplate ${c.metadata?.name || '(unnamed)'}`); templates.push(`${c.metadata?.name}-${w.name}-`); }
  }
  const inventoryClaims = new Set((k.status?.inventory?.entries || []).flatMap(e => {
    const [ins, name, group, kind] = String(e.id || '').split('_'); return ins === ns && group === '' && kind === 'PersistentVolumeClaim' ? [name] : [];
  }));
  for (const h of (hr?.items || []).filter(fluxOwned)) for (const e of h.status?.inventory?.entries || []) {
    const [ins, name, group, kind] = String(e.id || '').split('_'); if (ins === ns && group === '' && kind === 'PersistentVolumeClaim') inventoryClaims.add(name);
  }
  for (const c of pvcs?.items || []) if (c.metadata?.namespace === ns && (owned(c) || inventoryClaims.has(c.metadata.name) || claimNames.has(c.metadata.name)
    || templates.some(prefix => c.metadata.name.startsWith(prefix) && /^\d+$/.test(c.metadata.name.slice(prefix.length)))
    || (c.metadata.ownerReferences || []).some(r => ws.some(w => w.ns === ns && w.kind === r.kind && w.name === r.name)))) evidence.push(`PVC ${c.metadata.name}`);
  const sources = (rs?.items || []).filter(r => fluxOwned(r));
  return { ks: ksId(k), namespace: ns, evidence: [...new Set(evidence)].slice(0, 6), sources };
}

const leafResources = new Set(['/ConfigMap', '/Service', '/ServiceAccount', 'apps/Deployment',
  'helm.toolkit.fluxcd.io/HelmRelease', 'gateway.networking.k8s.io/HTTPRoute',
  'networking.k8s.io/Ingress', 'networking.k8s.io/NetworkPolicy', 'policy/PodDisruptionBudget']);
const appTemplateName = 'app-template';
const sourceGroup = 'source.toolkit.fluxcd.io';
const isAppTemplate = e => e.group === sourceGroup && e.kind === 'OCIRepository' && e.name === appTemplateName;

function leafInventory(k, h, ns, V, readChartSource) {
  const owned = V.inventoryOf(k), rendered = V.inventoryOf(h);
  const invalid = { why: 'the leaf inventories must be complete and contain only supported namespaced objects without duplicates' };
  if (!owned?.length || owned.length !== k.status.inventory.entries.length ||
      !rendered?.length || rendered.length !== h.status.inventory.entries.length) return invalid;
  const all = [...owned, ...rendered];
  if (all.some(e => e.ns !== ns || (!isAppTemplate(e) && !leafResources.has(`${e.group}/${e.kind}`))) ||
      new Set(all.map(e => `${e.group}/${e.kind}/${e.name}`)).size !== all.length) return invalid;

  const chart = all.find(isAppTemplate);
  const ref = h.spec?.chartRef;
  const localRef = ref?.namespace === undefined || ref.namespace === ns;
  if (!chart && !(localRef && ref?.name === appTemplateName)) return {};

  // The existing exact-head pin proof limits the PR to one image line. The
  // source must be in this Kustomization's inventory and be the release's sole
  // chart reference. Several Kustomizations can apply the same namespaced
  // app-template component, so a label on that object cannot prove membership.
  const ownedByLeaf = o => {
    const labels = o.metadata?.labels;
    return labels?.['kustomize.toolkit.fluxcd.io/name'] === k.metadata.name &&
      labels?.['kustomize.toolkit.fluxcd.io/namespace'] === k.metadata.namespace;
  };
  const releaseEntry = e => e.group === 'helm.toolkit.fluxcd.io' && e.kind === 'HelmRelease' && e.name === h.metadata.name;
  if (!owned.includes(chart) || h.metadata.namespace !== ns || !owned.some(releaseEntry) || !ownedByLeaf(h) ||
      !localRef || ref?.kind !== 'OCIRepository' || ref.name !== appTemplateName || h.spec.chart !== undefined) {
    return { why: 'the local app-template source must be inventoried by the leaf Kustomization and match its HelmRelease chartRef' };
  }

  const sources = readChartSource(ns);
  const source = sources?.items?.length === 1 ? sources.items[0] : null;
  const m = source?.metadata;
  const state = M.fluxSettleState(source);
  const revision = source?.status?.artifact?.revision;
  if (source?.kind !== 'OCIRepository' || typeof source.apiVersion !== 'string' || source.apiVersion.split('/')[0] !== sourceGroup ||
      m?.namespace !== ns || m.name !== appTemplateName || m.deletionTimestamp ||
      typeof m.uid !== 'string' || !m.uid || source.spec?.url !== 'oci://ghcr.io/bjw-s-labs/helm/app-template' ||
      state.state !== 'settled' || state.suspended || typeof revision !== 'string' || !revision.trim()) {
    return { why: 'the leaf app-template source is unreadable, unsettled or does not match the expected chart' };
  }
  return { chartSource: { uid: m.uid, generation: m.generation, revision } };
}

const pilotChartSourceArgs = ns => [`ocirepositories.${sourceGroup}`, '-n', ns, '--field-selector', `metadata.name=${appTemplateName}`];
const readPilotChartSource = ns => kget(pilotChartSourceArgs(ns));
const transientVolumes = new Set(['name', 'emptyDir', 'configMap', 'secret', 'downwardAPI', 'projected']);
const ephemeralOnly = spec => Array.isArray(spec?.containers) && spec.containers.length > 0 &&
  (spec.volumes || []).every(v => Object.keys(v).length === 2 && Object.keys(v).every(k => transientVolumes.has(k)));
const leafPath = /^kubernetes\/main\/apps\/[a-z0-9-]+\/[a-z0-9-]+$/;

export function pilotRecordRefusal(rec, pin) {
  if (!pin) return 'an explicit pilot PR and full head SHA are required';
  if (rec?.head !== pin.head || rec.pr !== pin.pr) return 'the pinned PR or exact head is unavailable or moved';
  if (rec.lane !== 'LANE-A') return `the pinned PR is ${rec.lane}/${rec.class}: ${rec.reason}`;
  if (rec.commit_count !== 1) return 'the pinned PR requires exactly one commit to prove its complete change';
  const target = rec.targets[0];
  if (rec.class !== 'cluster-change' || rec.cluster_effect !== 'immediate' || rec.targets.length !== 1 || !leafPath.test(target) ||
      rec.cluster_wide.length || rec.via_components.length || rec.own_images.length || rec.files.length !== 1 ||
      rec.files[0] !== `${target}/app/helmrelease.yaml`) return 'the pinned change does not name one private leaf HelmRelease path';
  if (rec.backup?.stateful) return 'the pinned target has durable state or a backup dependency';
  return null;
}

// Runtime evidence of one namespaced leaf. The inventory is a positive boundary
// on what Flux manages; controller and pod lists corroborate what actually runs.
export function pilotLeaf(rec, scope, { ks, hr, rs, backups, schedules, ceph, controllers }, nsFacts, rules, V, image, readChartSource = readPilotChartSource) {
  if (![ks, hr, rs, backups, schedules, ceph, ...Object.values(M.CONTROLLERS).map(k => controllers?.[k])].every(l => Array.isArray(l?.items))) {
    return { why: 'unreadable: leaf Flux, workload or storage lists' };
  }
  if (!ceph.items.length || ceph.items.some(c => c.status?.ceph?.health !== 'HEALTH_OK')) return { why: 'Ceph is not proved healthy' };
  const target = rec.targets[0];
  if (rules.cnpg_clients.some(c => c.paths.some(p => L.matchGlob(`${target}/x`, p) || p.startsWith(target + '/')))) {
    return { why: 'the leaf has a known CNPG storage dependency' };
  }
  const own = ks.items.filter(k => scope?.own?.includes(ksId(k)));
  const k = own[0], id = k && ksId(k);
  if (own.length !== 1 || String(k.spec?.path).replace(/^\.\//, '') !== `${target}/app` ||
      ks.items.some(o => (o.spec?.dependsOn || []).some(d => `${d.namespace || o.metadata.namespace}/${d.name}` === id))) {
    return { why: 'the target must be one Flux leaf without downstream Kustomizations' };
  }
  const ns = k.spec?.targetNamespace || k.metadata.namespace;
  const releases = V.workloadsOf(scope, ks, hr);
  const h = hr.items.filter(h => releases.helmreleases.includes(`${h.metadata.namespace}/${h.metadata.name}`));
  if (h.length !== 1 || releases.helmreleases.length !== 1 || releases.unread.length) {
    return { why: 'the leaf inventories must be complete and identify one HelmRelease' };
  }
  const inventory = leafInventory(k, h[0], ns, V, readChartSource);
  if (inventory.why) return inventory;
  const [w] = releases.workloads, live = M.scopeControllers(scope, ks, hr, controllers);
  if (releases.workloads.length !== 1 || w.kind !== 'Deployment' || w.ns !== ns || live.length !== 1 ||
      live[0].kind !== w.kind || live[0].ns !== w.ns || live[0].name !== w.name) return { why: 'the inventory and live ownership must agree on exactly one Deployment' };
  const f = nsFacts(ns);
  if (![f.pods, f.cronjobs, f.pvcs].every(l => Array.isArray(l?.items))) return { why: 'unreadable: leaf pods, CronJobs or persistent volume claims' };
  const storage = stateEvidence(k, hr, rs, f.pods, f.cronjobs, controllers, f.pvcs);
  const pods = V.podsOf(w, f.pods.items);
  const deployments = controllers.deployments.items.filter(o => o.metadata?.namespace === ns && o.metadata?.name === w.name);
  const d = deployments[0];
  if (deployments.length !== 1 || !d.metadata?.uid || !ephemeralOnly(d.spec?.template?.spec) ||
      !pods.every(p => ephemeralOnly(p.spec)) || storage.sources.length || storage.evidence.length) {
    return { why: 'the Deployment or its pods have durable or unverifiable storage' };
  }
  const templatePins = d.spec.template.spec.containers.map(c => V.parseImage(c.image)).filter(c => c?.repo === image.repo);
  if (templatePins.length !== 1 || templatePins[0].tag !== image.from.tag || templatePins[0].digest !== image.from.digest) {
    return { why: 'the Deployment template does not prove one matching previous digest pin' };
  }
  const rollout = V.factRollout([w], { pods: nsFacts, controllers: () => controllers });
  if (rollout.fact.result !== 'pass' || rollout.noPodRan) return { why: 'the leaf Deployment is not proved running, Ready and rolled out' };
  if (V.pilotImageFact(w, pods, image, image.from).result !== 'pass') return { why: 'the currently running image does not prove the previous digest pin' };
  return { ks: id, workload: { ns, name: w.name, uid: d.metadata.uid }, ...inventory };
}

const NIGHT_CONTROLLER = 'upgrade-shepherd-upgrade-night';
export function pilotControllerRefusal(run, rules) {
  const ns = rules.night.namespace;
  const jobs = M.readKubeList(run, ['cronjobs', '-n', ns, '--field-selector', `metadata.name=${NIGHT_CONTROLLER}`]);
  const c = jobs?.items?.length === 1 ? jobs.items[0] : null;
  return c?.metadata?.name === NIGHT_CONTROLLER && c.metadata.namespace === ns && typeof c.metadata.uid === 'string' && !!c.metadata.uid && !c.metadata.deletionTimestamp &&
    c.spec?.concurrencyPolicy === 'Forbid' && c.spec.suspend === false ? null : 'the night CronJob is suspended or its controller state is unreadable';
}

// The least time of night.claim.time_budget_seconds (counted from the run's start) that must be
// left when the pilot reserves the night's one slot (OP556). The checks after the reservation
// read the rollback claim within that budget, about 40 s later; past it they refuse, and the
// night's slot is used for nothing.
export const PILOT_RESERVE_MIN_LEFT_SECONDS = 60;

// Live asks for both halves at once (pilotRecoveryRefusal). The dry-run shadow asks for them
// apart (OP1544): the verifier's half is about this tick, the other is what an activation sets.
const NO_RECOVERY = 'rollback is unavailable: state, verdict and claim writes, the verifier and the bounded merge token are required';
const VERIFIER_INVALID = 'the verifier configuration (night.verify) is invalid';
export function pilotVerifierRefusal({ rules, V, verifier }) {
  if (!V?.verifyConfig(rules).ok) return VERIFIER_INVALID;
  return verifier?.completed === true ? null : 'the verifier did not complete this tick';
}
export function pilotWritesRefusal({ rules, C, token, write }) {
  return !write || rules.night.verify?.write_history_events !== true || !C?.claimConfig(rules).write ||
    !token?.can_merge || !token.names?.includes('checks:read') ? NO_RECOVERY : null;
}
export function pilotRecoveryRefusal(facts) {
  return pilotVerifierRefusal(facts) || pilotWritesRefusal(facts) ? NO_RECOVERY : null;
}

const strictCheckRefusal = (rec, facts, now, rules) => {
  const checks = L.evaluateChecks(L.expectedChecks(rec.files, rules).expected, facts?.checks, now, rules.check_max_age_days, { strict: true });
  return [...checks.failing, ...checks.missing, ...checks.pending, ...checks.stale].length ? 'the exact head has failed, missing or stale checks' : null;
};

const imagePinHold = (rec, image, holds) => L.holdMatches({ files: rec.files,
  packages: [{ name: rec.package, from: image.from.tag, to: image.to.tag, update: 'patch' }] }, holds)[0];

async function assessPilot({ rec, scope, initial, nsFacts, snapshot, V, H, C, rules, run, clock, startedAt, token, claimDeps, write, liveClasses, verifier, memory, facts, holdRules }) {
  const blockers = [];
  const add = why => { if (why) blockers.push(why); };
  const now = clock(), { pr, head } = rec;
  const image = V.pilotImageChange(rec, L.githubJson(REPO, `commits/${head}`, run), rules);
  const cfg = V.verifyConfig(rules);
  add(strictCheckRefusal(rec, facts, now, rules));
  add(pilotControllerRefusal(run, rules));
  add(H.pilotHistoryRefusal(snapshot, now, rules));
  add(pilotRecoveryRefusal({ rules, V, C, token, write, verifier }));
  if (liveClasses.length !== 1 || liveClasses[0] !== M.PILOT_CLASS) add('live selection requires the stateless-leaf class alone');
  if (!image) add('the exact head must edit only one third-party tag and digest pin with a known previous digest');
  const pinHold = image && imagePinHold(rec, image, holdRules);
  if (pinHold) add(`the pinned image tag is held: ${pinHold.why}`);
  const leaf = image ? pilotLeaf(rec, scope, initial, nsFacts, rules, V, image) : null;
  add(leaf?.why);
  if (!leaf || leaf.why || !cfg.ok) return { blockers, leaf: null, app: null, guard: null };
  const witnessAt = clock();
  const app = V.pilotAppWitness(scope, initial.ks, await httpGetJson(V.gatusQuery(PROM, witnessAt, cfg.gatus_sample_max_age_seconds)), witnessAt, cfg.gatus_sample_max_age_seconds);
  add(app.why);
  const recoverable = at => {
    const occupied = M.pilotRevertRefusal(pr, run);
    if (occupied) return occupied;
    if (!claimDeps) return 'the rollback claim backend is unavailable';
    const recScope = { pr, scope: { own: scope.own, hr: scope.own_hr }, workloads: [`Deployment ${leaf.workload.ns}/${leaf.workload.name}`] };
    return C.pilotClaimRefusal(claimDeps.read(), recScope, claimDeps.signature(), at, run);
  };
  const openMerges = (doc, sc) => V.openMergesRefusal({ doc, memory, scope: sc, rules, recent: V.readUnrecorded(doc, REPO, rules, run, clock()) });
  if (!blockers.length) add(openMerges(snapshot.saved.doc, scope));
  if (!blockers.length) add(recoverable(clock()));
  const fresh = at => at >= app.sample_at && at - app.sample_at < cfg.gatus_sample_max_age_seconds * 1000;
  const guard = {
    pin: { pr, head }, fresh,
    priorMergeKnown: H.priorMergeKnown(snapshot, rules),
    recheck(reservation) {
      const ctl = M.pilotNightRefusal(PILOT_NIGHT, clock(), rules.night.timezone) ?? pilotControllerRefusal(run, rules);
      if (ctl) return ctl;
      const read = M.readNamedConfigMap(rules.night.state_configmap, run);
      if (!read?.cm?.metadata?.resourceVersion) return 'unreadable: the ordinary lane control';
      const orders = M.readNamedConfigMap(rules.night.work_orders_configmap, run);
      if (!orders) return 'unreadable: work orders at the merge call';
      try {
        if (Object.values(orders.cm?.data || {}).some(v => JSON.parse(v)?.status === 'claimed')) return 'another work order is claimed';
        const next = H.readReplay(run);
        const debt = H.pilotHistoryRefusal(next, clock(), rules, reservation);
        if (debt) return debt;
        const holds = L.fetchHoldRules(REPO, run);
        const facts = L.gatherFacts(REPO, pr, run, rules);
        const current = L.classify(facts, rules, { now: clock(), holdRules: holds, historyItems: H.historyItems(next.saved.doc) });
        const changed = pilotRecordRefusal(current, { pr, head }) ?? strictCheckRefusal(current, facts, clock(), rules);
        if (changed) return changed;
        if (current.package !== rec.package || current.from !== rec.from || current.to !== rec.to || current.update_type !== rec.update_type) {
          return 'the pinned change no longer matches the package evidence selected by the tick';
        }
        const held = imagePinHold(current, image, holds);
        if (held) return `the pinned image tag is held: ${held.why}`;
        const flux = M.readSettleFacts(REPO, rules, run);
        const sc = M.settleScope(current, flux.ks, flux.hr);
        const settled = M.settleVerdict(flux, sc, rules);
        if (!settled.settled) return `settle gate at the pilot boundary: ${settled.blockers[0]}`;
        const open = openMerges(next.saved.doc, sc);
        if (open) return open;
        const storage = { rs: kget(['replicationsources.volsync.backube', '-A']), backups: kget(['backups.postgresql.cnpg.io', '-A']),
          schedules: kget(['scheduledbackups.postgresql.cnpg.io', '-A']), ceph: kget(['cephclusters.ceph.rook.io', '-A']) };
        const perNs = ns => ({ pods: kget(['pods', '-n', ns]), cronjobs: kget(['cronjobs', '-n', ns]), pvcs: kget(['persistentvolumeclaims', '-n', ns]) });
        const actual = pilotLeaf(current, sc, { ...flux, ...storage }, perNs, rules, V, image);
        if (actual.why) return actual.why;
        if (JSON.stringify(actual) !== JSON.stringify(leaf)) return 'the leaf identity changed after selection';
        const mapping = V.gatusEndpoints(sc, flux.ks, { unique: true });
        if (mapping.unread.length || mapping.names.length !== 1 || mapping.names[0] !== app.name) return 'the leaf Gatus endpoint changed after selection';
        return recoverable(clock());
      } catch { return 'the ordinary pilot preflight could not be read at the merge boundary'; }
    },
    reserve() {
      const left = Math.floor((claimDeps?.budget.left() ?? 0) / 1000);
      if (left < PILOT_RESERVE_MIN_LEFT_SECONDS) return { why: `this run was too slow: ${left}s of its time budget are left, under the ${PILOT_RESERVE_MIN_LEFT_SECONDS}s the last checks need; the night's slot stays unused` };
      return H.reservePilot({ snapshot: H.readReplay(run), rec, proof: { ...leaf, app, image }, repo: REPO, now: clock(), startedAt, rules, env: childEnv });
    },
  };
  return { blockers, leaf, app, guard };
}

// ── OP1544: the pilot shadow (dry-run only) ──────────────────────────────────
// Which open lane-A PRs the live pilot would accept, read-only. It calls the rule
// functions of assessPilot in its order, each PR pinned to its own head:
// pilotRecordRefusal, the PR's gates, strictCheckRefusal, the image pin and its hold,
// pilotLeaf, the Gatus witness, the earlier merges without a final verdict
// (openMergesRefusal) and the revert destination. A PR that passes them gets what
// live's merge step reads next: evaluate() and the settle gate (night-merge.mjs), from the
// tick's own rehearsal when that was of this PR, and last what live asks as it reserves the
// night's slot: is this exact change in the history, ready (pilotItem). It keeps no copy of a
// rule. A PR that has a blocker gets no further check, so refused PRs do not use up the runtime
// checks. When more PRs need a runtime check than one tick makes, the next tick starts after them.
// What belongs to the lane, not the PR, is listed once: `tick` (the merge window, the night
// CronJob, the history slot, the verifier, a pause or rollback stop, and what the rehearsal
// found: a change lock it could not take, a shepherd Job that can merge) and `activation`
// (what an activation PR sets: live mode, an explicit pin and its night, the class allowlist, verdict and
// claim writes). NOT_CHECKED is the rest: the rollback claim (night-claim.mjs
// pilotClaimRefusal; live runs the coordination library for it before the merge step), and what
// live does once it holds the lock (it writes the history slot and the merging phase, repeats
// its reads between those writes, and calls GitHub). would_merge.reason and the evidence line
// say so.
// Every read goes through the run it is handed (the tick's read-only runner) or getJson, and
// each gets at most the time left of the shadow's budget. So does the pause evaluate() makes
// while GitHub computes a PR's mergeability.
// It is handed no write function. A failure in one PR becomes that PR's blocker. The tick
// catches a failure of the whole and records it; it never fails or holds the tick.
export const SHADOW_LIMITS = Object.freeze({ max_prs: 50, max_deep: 5, budget_ms: 30e3, chars: 200 });
const SHADOW_READ_MS = 15e3; // the most one read may take; less when less of the budget is left
// The schedule of the lane (every 15 minutes). A tick's own time says whose turn it is, so the
// rotation of the runtime checks needs no memory: no ConfigMap key holds it (OP1558).
export const SHADOW_TURN_MS = 900e3;
// Of n PRs that need a runtime check, the place where the tick of time `at` starts: `max` further
// than the tick before, so ticks in a row reach all of them. In order when one tick can do all.
export const shadowStart = (at, n, max) => (n > max ? (Math.floor(at / SHADOW_TURN_MS) * max) % n : 0);
const UNCHECKED = 'not checked: ';
const SHADOW_OUT_OF_TIME = `${UNCHECKED}the shadow time budget is used this tick`;
export const NOT_CHECKED = Object.freeze(['the rollback claim', 'what live writes and reads again once it holds the change lock']);
const windowGate = b => typeof b === 'string' && b.startsWith('outside the merge window (');
// What the dry-run rehearsal of the merge step found that holds the tick, not one PR, in the
// step's own words: a lock it could not take (or a pause it read before the take) and a Job
// that can merge (F4). A local run (no --write-state) takes no lock and so never asks what an
// expired one did: M.LOCK_UNPROVED then stands for the question, and pilotShadow answers it.
// Then the two limits live applies to the clock before the call: `at` is when the step ended,
// and live gets there no earlier.
export function stepConditions({ step, at, startedAt, windowOpen, rules }) {
  const { lock, shepherd_jobs: jobs } = step, out = [];
  if (lock.outcome === 'not-taken' || !['absent', 'free', 'expired'].includes(lock.before?.state)) out.push(lock.why);
  else if (lock.before.state === 'expired' && lock.outcome.startsWith('not-taken')) out.push(M.LOCK_UNPROVED);
  if (jobs && (!jobs.readable || jobs.active.length)) out.push(`F4 ${jobs.why}`);
  const win = windowOpen(at), age = Math.round((at - startedAt) / 1000), max = M.lockConfig(rules).max_gate_age_seconds;
  if (!win.open && windowOpen(startedAt).open) out.push(`the merge window closed during the tick (now ${win.local})`);
  if (age > max) out.push(`the tick's gates were ${age}s old when the merge step ended, over ${max}s`);
  return out;
}
export async function pilotShadow({ lanes, scopes, initial, nsFacts, snapshot, V, H, C, rules, run, clock, token, write, liveClasses, verifier, memory = null, factsByPr,
  holdRules, stop = null, step = null, startedAt = null, windowOpen = null, rereadPause = M.sleepSync, getJson = httpGetJson, prom = PROM, repo = REPO, limits = SHADOW_LIMITS, spent = (t0 => () => performance.now() - t0)(performance.now()) }) {
  const cut = t => (t == null ? null : String(t).slice(0, limits.chars));
  const now = clock();
  // Whole milliseconds: a time limit with a fraction is refused by Node, and 0 means no limit
  // to a command, so a read starts only with at least 1 ms left.
  const left = () => Math.floor(limits.budget_ms - spent());
  // late: a read of this PR was refused, or failed, with the budget used. The rules turn a
  // failed read into a refusal of their own, which would blame the PR for the clock, so what
  // they say after that is dropped and the PR reads as not checked.
  let late = false;
  const share = () => {
    if (left() >= 1) return Math.min(SHADOW_READ_MS, left());
    late = true;
    throw new Error(SHADOW_OUT_OF_TIME);
  };
  const timed = (cmd, argv, o = {}) => {
    const timeoutMs = Math.min(o.timeoutMs ?? SHADOW_READ_MS, share());
    let out = null;
    try { out = run(cmd, argv, { ...o, timeoutMs }); return out; } finally { if (out === null && left() < 1) late = true; }
  };
  const kgetTimed = kgetBy(timed);
  const nsRead = new Map();
  const nsWithin = ns => { if (!nsRead.has(ns)) nsRead.set(ns, nsFacts(ns, kgetTimed)); return nsRead.get(ns); };
  // evaluate() waits for GitHub at most 14 s in all; it does so only when the wait fits.
  const wait = ms => {
    if (left() <= ms) { late = true; throw new Error(SHADOW_OUT_OF_TIME); }
    rereadPause(ms);
  };
  // The half of live's merge step that reads the PR: { refusals, settle }.
  let settleFacts = null; // read once, for every PR the rehearsal was not of
  const mergeReads = rec => {
    const v = step?.verdict;
    if (v?.pr === rec.pr && v.head === rec.head && 'facts' in v) return { refusals: v.pr_refusals.filter(b => b !== step.lock.why), settle: step.settle };
    return { refusals: M.evaluate({ repo, pr: rec.pr, head: rec.head, rules, now: clock(), run: timed, rereadPause: wait }).refusals,
      settle: M.settleCheck({ rules, scope: scopes?.get(rec.pr), facts: settleFacts ??= M.readSettleFacts(repo, rules, timed) }) };
  };
  // The rehearsal has no proof of what an expired live lock did (a local run did not even ask),
  // so ask as live does, with the proof from history. null: live would take the lock over.
  const expiredLockWhy = () => {
    const read = M.readNamedConfigMap(M.LOCK.name, timed), lock = M.lockStatus(read, now);
    return lock.why ?? (lock.state === 'expired' && M.lockUnproved(read.cm.data, H?.priorMergeKnown(snapshot, rules)) ? M.LOCK_UNPROVED : null);
  };
  const lane = { tick: [], activation: [], not_checked: [...NOT_CHECKED], deep_checked: 0, unchecked: [], omitted: 0, error: null };
  const tickWhy = why => { if (why && !lane.tick.includes(cut(why))) lane.tick.push(cut(why)); };
  if (stop) tickWhy(stop);
  if (lanes.length) {
    try { tickWhy(pilotControllerRefusal(timed, rules)); } catch (e) { tickWhy(`unreadable: the night CronJob (${scrubEvidence(M.publicDetail(e?.message), 120)})`); }
    tickWhy(H ? H.pilotHistoryRefusal(snapshot, now, rules) : 'ordinary upgrade held: durable history is unreadable or incomplete');
    tickWhy(pilotVerifierRefusal({ rules, V, verifier }));
    for (const why of step ? stepConditions({ step, at: now, startedAt, windowOpen, rules }) : []) tickWhy(why === M.LOCK_UNPROVED ? expiredLockWhy() : why);
  }
  lane.activation.push('dry run: live mode and an explicit UPGRADE_NIGHT_PILOT_PR, UPGRADE_NIGHT_PILOT_HEAD and UPGRADE_NIGHT_PILOT_NIGHT are required');
  if (liveClasses.length !== 1 || liveClasses[0] !== M.PILOT_CLASS) lane.activation.push('live selection requires the stateless-leaf class alone');
  const writes = pilotWritesRefusal({ rules, C, token, write });
  if (writes) lane.activation.push(writes);
  const cfg = V.verifyConfig(rules);
  let gatus = null, recent = null; // each read once, for every PR
  const failed = e => `the shadow check failed: ${scrubEvidence(M.publicDetail(e?.message), 150)}`;
  // First what needs no read, of every PR. The PRs that pass it need a runtime check, and take
  // turns when they are more than one tick checks.
  const asked = lanes.slice(0, limits.max_prs).map(rec => {
    const blockers = [];
    const add = why => { if (why) blockers.push(why); };
    try {
      const shape = pilotRecordRefusal(rec, { pr: rec.pr, head: rec.head });
      if (shape) add(shape);
      else {
        if (!Array.isArray(rec.gates?.blockers)) add('unreadable: the gates of this PR');
        for (const b of rec.gates?.blockers || []) if (windowGate(b)) tickWhy(b); else add(b);
        add(strictCheckRefusal(rec, factsByPr?.get(rec.pr), now, rules));
        if (!holdRules) add('unreadable: .renovate/holds.json5');
      }
    } catch (e) { add(failed(e)); }
    return { rec, blockers };
  });
  const passed = asked.filter(x => !x.blockers.length), start = shadowStart(startedAt ?? now, passed.length, limits.max_deep);
  for (const { rec, blockers } of [...passed.slice(start), ...passed.slice(0, start)]) {
    late = false;
    const add = why => { if (why && !late) blockers.push(why); };
    try {
      if (lane.deep_checked >= limits.max_deep) add(`${UNCHECKED}at most ${limits.max_deep} PRs get the runtime check per tick`);
      else if (left() < 1) add(SHADOW_OUT_OF_TIME);
      else {
        lane.deep_checked++;
        const image = V.pilotImageChange(rec, L.githubJson(repo, `commits/${rec.head}`, timed), rules);
        if (!image) add('the exact head must edit only one third-party tag and digest pin with a known previous digest');
        const pinHold = image && holdRules && imagePinHold(rec, image, holdRules);
        if (pinHold) add(`the pinned image tag is held: ${pinHold.why}`);
        const scope = scopes?.get(rec.pr);
        const leaf = image ? pilotLeaf(rec, scope, initial, nsWithin, rules, V, image, ns => kgetTimed(pilotChartSourceArgs(ns))) : null;
        add(leaf?.why);
        if (leaf && !leaf.why) {
          if (!cfg.ok) add(VERIFIER_INVALID);
          else {
            if (!gatus) {
              const at = clock(), timeoutMs = share();
              gatus = { at, answer: await getJson(V.gatusQuery(prom, at, cfg.gatus_sample_max_age_seconds), timeoutMs) };
              if (!gatus.answer && left() < 1) late = true;
            }
            add(V.pilotAppWitness(scope, initial.ks, gatus.answer, gatus.at, cfg.gatus_sample_max_age_seconds).why);
          }
        }
        if (!blockers.length && !late && snapshot?.history) add(V.openMergesRefusal({ doc: snapshot.saved.doc, memory, scope, rules, recent: recent ??= V.readUnrecorded(snapshot.saved.doc, repo, rules, timed, now) }));
        if (!blockers.length) add(M.pilotRevertRefusal(rec.pr, timed));
        if (!blockers.length && !late) {
          const { refusals, settle } = mergeReads(rec);
          for (const b of [...refusals, ...settle.blockers.map(b => `settle gate: ${b}`)]) add(b);
        }
        // a history that could not be read is the tick's condition above
        if (!blockers.length && snapshot?.history) add(H.pilotItem({ history: snapshot.history, rec, repo, at: new Date(now).toISOString() }).why);
      }
    } catch (e) { add(failed(e)); }
    if (late) blockers.push(SHADOW_OUT_OF_TIME);
  }
  const prs = asked.map(({ rec, blockers }) => {
    const pr = rec?.pr ?? null;
    if (blockers[0]?.startsWith(UNCHECKED)) lane.unchecked.push(pr);
    return { pr, head: rec?.head ?? null, qualifies: blockers.length === 0, first_blocker: cut(blockers[0] ?? null), blockers: blockers.length };
  });
  lane.omitted = Math.max(0, lanes.length - limits.max_prs);
  return { prs, lane };
}
// What the tick calls: never rejects. A failure of the whole shadow is its answer.
export async function safePilotShadow(args) {
  try { return await pilotShadow(args); } catch (e) { return { prs: null, lane: { error: `the pilot shadow did not finish: ${scrubEvidence(M.publicDetail(e?.message), 150)}` } }; }
}

// ── OP1544: one evidence line per tick ───────────────────────────────────────
// The state keeps only the last tick of a night. This line keeps every tick in the
// log (Loki): `{namespace="upgrade-agent", container="night"} |= "haynes.upgrade-night-tick/v1" | json`.
// It is built from the summary alone, every string is cut and scrubbed (no token,
// header, URL or address), every list is capped, and building it never throws.
export const TICK_SCHEMA = 'haynes.upgrade-night-tick/v1';
const EVIDENCE_CHARS = 160, EVIDENCE_ITEMS = 10;
const SCRUB_CHARS = 640; // what the scrub reads of a text: the patterns are slow on a long one
// A name that ends in one of these words (not onepassword alone, an app here), then : or =, then
// its value (quoted, to the closing quote or the end, or one word). The quotes may be escaped, as
// in JSON inside a string. And the same pair in a query string, whose whole address goes, with or
// without a scheme.
const SECRET_NAME = '(?!onepassword\\\\*["\']?\\s*[:=])[\\w.-]*(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|x-amz-(?:signature|credential))';
const SECRET_PAIR = new RegExp(`(?<![\\w.-])${SECRET_NAME}\\\\*["']?\\s*[:=]\\s*(?:\\\\*"[^"]*(?:"|$)|\\\\*'[^']*(?:'|$)|\\S+)`, 'gi');
const SECRET_QUERY = new RegExp(`(?<![^\\s"'])[^\\s"']*[?&;]${SECRET_NAME}=[^\\s"']*`, 'gi');
export const WRITE_KINDS = Object.freeze(['records', 'retries', 'mirrors', 'rollback']);
export function scrubEvidence(text, cap = EVIDENCE_CHARS) {
  if (text === null || text === undefined) return null;
  let t = String(text);
  // cut first, and drop the word the cut went through: half a token has no shape to recognise
  if (t.length > SCRUB_CHARS) t = `${t.slice(0, SCRUB_CHARS).replace(/\S*$/, '')}...`;
  t = t.toWellFormed().replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\b(?:authorization|proxy-authorization|cookie|x-[a-z-]*token)\\*["']?\s*[:=]\s*\S+(?:\s+\S+)?/gi, '[redacted]')
    .replace(/\b(?:bearer|basic)\s+\S+/gi, '[redacted]')
    .replace(SECRET_QUERY, '[url]').replace(SECRET_PAIR, '[redacted]')
    .replace(/\b(?:gh[pousr]_[\w.-]{8,}|github_pat_[A-Za-z0-9_]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+)/g, '[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
    .replace(/(?<![\w.%+-])[\w.%+-]+:[^\s/@"'\\]+@(?!sha\d+:)[\w.-]+/g, '[redacted]') // user:password@host, not tag@sha256:
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[address]')
    .replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, '[address]')
    .replace(/(?<![\w:])(?:(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)(?![\w:])/gi, '[address]') // fe80::1, ::1
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.svc(?:\.cluster\.local)?\b(?::\d+)?/gi, '[address]')
    .replace(/\s+/g, ' ').trim();
  if ([...t].length > cap) t = `${[...t].slice(0, cap - 3).join('')}...`;
  return t;
}
const evPr = x => (Number.isSafeInteger(x?.pr) ? x.pr : null);
const evLen = x => (Array.isArray(x) ? x.length : null);
const evPrs = list => (Array.isArray(list) ? list.map(x => (Number.isSafeInteger(x) ? x : evPr(x))).filter(n => n !== null).slice(0, EVIDENCE_ITEMS) : []);
export function githubWritesByKind(parts = {}) {
  return Object.fromEntries(WRITE_KINDS.map(k => [k, Number.isSafeInteger(parts[k]) && parts[k] > 0 ? parts[k] : 0]));
}
export function tickEvidence(summary, extra = {}) {
  try {
    const s = summary || {}, v = s.verify || {}, h = s.history || {}, o = s.owed_work || {}, ms = s.merge_step || {}, ps = s.pilot_shadow, sl = s.pilot_shadow_lane;
    const by = githubWritesByKind(s.github_writes_by_kind);
    const line = {
      schema: TICK_SCHEMA, at: scrubEvidence(s.at, 40), mode: scrubEvidence(s.mode, 10),
      window: s.window ? { local: scrubEvidence(s.window.local, 10), open: s.window.open === true } : null,
      would_merge: evPr(s.would_merge),
      ...('would_merge_broad' in s ? { would_merge_broad: evPr(s.would_merge_broad) } : {}),
      why_none: scrubEvidence(s.why_none),
      merge_step: { pr: evPr(ms), verdict: scrubEvidence(ms.verdict, 24), chosen: typeof ms.chosen === 'boolean' ? ms.chosen : null,
        merge_call: scrubEvidence(ms.merge_call, 40), why: scrubEvidence(ms.why), pr_refusal: scrubEvidence(ms.pr_refusals?.[0]), lane_refusal: scrubEvidence(ms.lane_refusals?.[0]) },
      owed_work: { paused: o.paused === true, control: scrubEvidence(o.control, 16), outstanding: evLen(o.outstanding),
        revert: scrubEvidence(o.revert?.outcome ?? s.revert?.outcome ?? null) },
      activity: s.activity ? { action: scrubEvidence(s.activity.action, 16), pr: evPr(s.activity) } : null,
      pilot_first_blocker: scrubEvidence(s.pilot?.blockers?.[0] ?? null),
      ...(Array.isArray(ps) || sl ? { pilot_shadow: {
        checked: Array.isArray(ps) ? ps.length - (evLen(sl?.unchecked) ?? 0) : null, unchecked: Array.isArray(sl?.unchecked) ? sl.unchecked.length + (sl.omitted || 0) : null,
        qualifying: evPrs((ps || []).filter(x => x?.qualifies === true)),
        first_lane_blocker: scrubEvidence(sl?.tick?.[0]), not_checked: scrubEvidence(sl?.not_checked?.join('; ')), error: scrubEvidence(sl?.error) } } : {}),
      verifier: v.error ? { error: scrubEvidence(v.error) } : {
        candidates: Number.isSafeInteger(v.candidates) ? v.candidates : null, evaluated: evLen(v.evaluated),
        verified: evLen(v.verdicts?.verified), failed: evLen(v.verdicts?.failed), not_yet: evLen(v.verdicts?.['not-yet']),
        cannot_tell: evLen(v.verdicts?.['cannot-tell']), replaced: evLen(v.verdicts?.replaced), needs_person: evLen(v.needs_person) },
      history: h.error ? { error: scrubEvidence(h.error), write: scrubEvidence(h.write, 16) }
        : { write: scrubEvidence(h.write, 16), written: h.written === true, events: Number.isSafeInteger(h.events) ? h.events : null },
      github_writes: Number.isSafeInteger(s.github_writes) ? s.github_writes : null, github_writes_by_kind: by,
      counts: s.counts && typeof s.counts === 'object' ? Object.fromEntries(Object.entries(s.counts).slice(0, 12).map(([k, n]) => [scrubEvidence(k, 24), Number.isSafeInteger(n) ? n : null])) : null,
      error: scrubEvidence(s.error ?? null),
      state: scrubEvidence(extra.state ?? null, 40), exit: Number.isSafeInteger(extra.exit) ? extra.exit : null,
    };
    return JSON.stringify(line);
  } catch (e) {
    return JSON.stringify({ schema: TICK_SCHEMA, error: `the evidence line could not be built: ${scrubEvidence(e?.message, 80)}`, exit: Number.isSafeInteger(extra?.exit) ? extra.exit : null });
  }
}
// One JSON object on one stderr line, no timestamp prefix, so `| json` parses it whole.
function logTickEvidence(summary, extra) {
  try { console.error(tickEvidence(summary, extra)); } catch { /* the line is evidence, never a reason to fail the tick */ }
}

// ── the tick ─────────────────────────────────────────────────────────────────
const isDrillAttempt = it => it.attempts.at(-1)?.drill === true;
const rollbackStates = ['failed', 'reverting', 'reverted_unverified'];
function owedItems(history) {
  if (!history) return null;
  return [...history.items.values()].flatMap(({ item }) => {
    const anchor = item.rollback;
    return anchor && !isDrillAttempt(item) && [...rollbackStates, 'merged_unverified', 'awaiting_pin'].includes(item.state)
      ? [{ pr: anchor.pr, merge_commit: anchor.sha, state: item.state }] : [];
  });
}
// OP1600: the lane's own merges that hold its next one (upgrade-history.mjs pilotHistoryRefusal)
// and that no later tick settles: a person must. By the item's state, not by a recent event, so
// the morning message says it for as long as the gate holds. That includes a merge whose outcome
// was never read (merge_unknown): nothing in the lane reads that PR again.
export function heldItems(history) {
  return [...(history?.items || [])].flatMap(([id, { item }]) => {
    const anchor = item.rollback;
    const free = anchor ? item.state === 'done' || (item.state === 'reverted' && anchor.recovery === 'verified')
      : item.attempts.at(-1)?.actor?.kind !== 'lane' || ['needed', 'held', 'blocked', 'unknown', 'closed'].includes(item.state);
    return free || [...rollbackStates, 'merged_unverified', 'awaiting_pin'].includes(item.state)
      ? [] : [{ item: id, pr: anchor?.pr ?? item.carrier?.pr ?? null, state: item.state }];
  });
}

// The dev-env declaration writers require their session filesystem or operator API
// identity. This record uses the lane's existing state writer and responder read.
const ACTIVITY_SCHEMA = 'haynes.upgrade-night-activity/v1';
const ACTIVITY_TTL_SECONDS = 4 * 3600;
const ACTIVITY_SCOPE_MAX = 64;
const objectId = /^(Kustomization|HelmRelease|Deployment|StatefulSet|DaemonSet|CronJob)\/[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9.-]{0,252}$/;
const sha = /^[a-f0-9]{40}$/;
const epoch = ms => Math.floor(ms / 1000);
function activityScope(scope, workloads, hr) {
  return [...new Set([
    ...(scope?.own || []).map(id => `Kustomization/${id}`),
    ...[...(scope?.own_hr || []), ...hr].map(id => `HelmRelease/${id}`),
    ...workloads.map(w => `${w.kind}/${w.ns}/${w.name}`),
  ])].filter(id => objectId.test(id)).sort();
}

export function readActivity(raw, now) {
  let a;
  try { a = JSON.parse(raw || 'null'); } catch { return null; }
  return a?.schema === ACTIVITY_SCHEMA && Number.isSafeInteger(a.pr) && a.pr > 0 && typeof a.head === 'string' && sha.test(a.head) &&
    ['upgrade', 'rollback'].includes(a.action) && (a.action === 'upgrade' ? a.original_merge === null : typeof a.original_merge === 'string' && sha.test(a.original_merge)) &&
    Number.isSafeInteger(a.started_at) && a.started_at > 0 && a.started_at <= epoch(now) && Number.isSafeInteger(a.until) &&
    a.until > epoch(now) && a.until - a.started_at <= ACTIVITY_TTL_SECONDS &&
    Array.isArray(a.scope) && a.scope.length > 0 && a.scope.length <= ACTIVITY_SCOPE_MAX && a.scope.every(id => typeof id === 'string' && objectId.test(id)) ? a : null;
}

export function activityComplete(a, doc, history) {
  if (!a || !history || history.errors.length) return false;
  const merged = a.original_merge ?? doc?.events.find(e => e.type === 'merged' && e.actor.kind === 'lane' &&
    e.carrier?.pr === a.pr && e.carrier.head === a.head && epoch(Date.parse(e.at)) >= a.started_at)?.evidence?.merge_commit;
  return !!merged && [...history.items.values()].some(({ item }) => item.rollback?.pr === a.pr &&
    item.rollback.sha === merged && ['done', 'reverted', 'escalated'].includes(item.state));
}

function activityTracker({ rules, run, clock, write, stateVersion }) {
  let failed = false, foreignVersion = false;
  const read = () => M.readNamedConfigMap(rules.night.state_configmap, run)?.cm;
  const save = (cm, value) => {
    const rv = cm?.metadata?.resourceVersion;
    if (!rv || !M.pauseState(cm)) return false;
    const w = writeLaneState({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...STATE, resourceVersion: rv },
      data: { activity: JSON.stringify(value) } }, ACTIVITY_MANAGER);
    if (!w.ok || !w.rv) failed = true;
    else if (rv === stateVersion) stateVersion = w.rv;
    else foreignVersion = true;
    return w.ok && !!w.rv;
  };
  return {
    get failed() { return failed; },
    // The activity manager only changes its own key. A chain of its successful
    // CAS writes can advance the tick's ledger snapshot; an intervening writer
    // still invalidates the snapshot that authorized routine PR writes.
    get stateVersion() { return stateVersion; },
    get foreignVersion() { return foreignVersion; },
    prune(cm, doc, history) {
      const active = readActivity(cm.data.activity, clock());
      if (write && cm.data.activity && cm.data.activity !== 'null' && (!active || activityComplete(active, doc, history)) && save(cm, null)) return null;
      return active;
    },
    merge(args, spec) {
      let active = null, prior = null;
      if (spec) {
        const cm = read();
        const control = cm ? M.pauseState(cm) : null;
        prior = readActivity(cm?.data?.activity, clock());
        const same = prior?.pr === spec.pr && (spec.action === 'rollback'
          ? prior.action === 'upgrade' || prior.original_merge === spec.original_merge
          : prior.action === 'upgrade' && prior.head === spec.head);
        const started_at = epoch(clock());
        active = { schema: ACTIVITY_SCHEMA, ...spec, started_at, until: started_at + ACTIVITY_TTL_SECONDS };
        const why = !control || (control.pause && !args.owedRevert) ? M.pauseRefusal(control, 'before declaring the change')
          : prior && !same ? 'another upgrade-night activity is active'
            : !readActivity(JSON.stringify(active), clock()) ? 'the change has no bounded activity scope' : null;
        if (why || !save(cm, active)) {
          const refusal = why || 'the scoped activity could not be written before the change';
          return { lock: { configmap: `${M.LOCK.namespace}/${M.LOCK.name}`, outcome: 'not-taken', why: refusal },
            verdict: { verdict: 'not-run', why: refusal } };
        }
      }
      const step = M.laneMergeStep(args);
      if (active && !['merged', 'merge-unknown'].includes(step.verdict.verdict)) {
        const latest = read();
        if (latest?.data?.activity === JSON.stringify(active)) save(latest, readActivity(JSON.stringify(prior), clock()));
      }
      return step;
    },
  };
}

export function revertPhase({ mode, write, drill, stopped = false, history, ver, V, H, C, rules, run, env, token, clock, now,
  holder, claimDeps, proveHistory, mergeStep = M.laneMergeStep, open = M.openRevert, activity = null }) {
  const at = new Date(now).toISOString();
  const nightOf = t => V.nightOf(t, rules.night.timezone);
  const items = [...(history?.items.values() || [])].map(s => s.item).filter(it => it.rollback);
  const owedAt = it => Date.parse(it.rollback.owed_at ?? it.observed_at);
  const allPending = items.filter(it => rollbackStates.includes(it.state));
  if (!stopped && (drill || items.some(isDrillAttempt))) stopped = !!M.pauseRefusal(M.readPause(rules, run), 'before a drill');
  if (stopped) drill = '';
  const pending = allPending.filter(it => !stopped || !isDrillAttempt(it)).sort((a, b) => owedAt(a) - owedAt(b));
  const fresh = Object.values(ver.records || {}).find(r => !r.practice && !r.recovery &&
    r.verdict_at === at && r.verdict === 'failed' && r.attribution === 'own-regression');
  const validDrill = /^[1-9]\d*$/.test(drill) && Number.isSafeInteger(Number(drill));
  const completed = items.find(it => {
    const at = it.rollback.revert_failed_at ?? it.rollback.revert_at;
    return at && nightOf(Date.parse(at)) === nightOf(now);
  });
  const cleared = !stopped && items.find(it => it.state === 'reverted' && isDrillAttempt(it));
  const requested = validDrill && items.find(it => it.rollback.pr === Number(drill) && it.state === 'done');
  const item = pending[0] ?? (!fresh ? requested || (drill ? null : cleared) || null : null);
  const anchor = item?.rollback;
  const targetPr = anchor?.pr ?? fresh?.pr ?? (validDrill ? Number(drill) : completed?.rollback.pr);
  const isDrill = (!!item && isDrillAttempt(item)) || !!(requested && item === requested) || (!!drill && !item && !fresh);
  const result = (outcome, extra = {}) => ({ stop: true, outcome, pr: targetPr, merge_commit: anchor?.sha ?? fresh?.merge_commit ?? completed?.rollback.sha ?? null,
    drill: isDrill, events: [], writes: 0, ...extra });
  const regression = !!(item || fresh || drill);
  if (mode === 'live' && !history) return result(regression ? 'revert owed, cannot write history' : 'history unreadable: no live merge');
  if (!regression) return completed && mode === 'live'
    ? result(completed.rollback.revert_failed_at ? 'night stopped: revert needs a person' : 'night stopped after revert') : null;
  if (drill && !validDrill && !pending.length && !fresh) return result('invalid drill PR number');
  const reason = isDrill ? 'drill requested in git' : fresh?.why ?? 'the lane verifier recorded an attributable regression';
  if (mode !== 'live') {
    if (allPending.length > 1) return result('multiple reverts owed: needs a person');
    if (item?.state === 'reverted_unverified' || item?.state === 'reverted') return result('revert already merged');
    if (isDrill) {
      const target = L.revertTarget(M.REPO, targetPr, run);
      if (!target || (anchor && anchor.sha !== target.sha)) return result('drill target is not a readable squash merge on main');
      return result('would revert (drill)', { merge_commit: target.sha, reason });
    }
    return result('would revert', { reason });
  }
  if (!write || !V.verifyConfig(rules).ok || !rules.night.verify.write_history_events) {
    return result('revert owed, cannot write history', { reason });
  }
  const debtControl = M.readPause(rules, run);
  if (!debtControl || (debtControl.pause && isDrill)) {
    return result('revert held by pause control', { reason: M.pauseRefusal(debtControl, 'before proving rollback history') });
  }
  if (!proveHistory()) return result('revert owed, cannot write history', { reason });
  const make = (type, to, evidence = {}, extra = {}) => H.makeEvent({
    item_id: item.id, type, from: item.state, to, at, actor: { kind: 'lane' }, recorded_by: 'lane',
    attempt: item.attempts.at(-1).n + Number(type === 'drill-requested'), carrier: { repo: M.REPO, pr: targetPr },
    ...(isDrill ? { drill: true } : {}), reason, evidence: { merge_commit: anchor.sha, ...evidence }, ...extra,
  });
  if (!item) {
    if (fresh) return result('revert owed, recording the failed verification first', { reason });
    return result(completed?.rollback.pr === targetPr || items.some(it => it.rollback.pr === targetPr && it.attempts.at(-1)?.drill)
      ? 'drill already attempted: clear its git setting' : 'live drill needs a verified lane merge in history', { reason });
  }
  if (item.state === 'reverted_unverified') return result('night stopped: verifying recovery', { revert_pr: anchor.revert_pr, revert_commit: anchor.revert_sha });
  if (item.state === 'reverted') return result('night stopped: clearing verified drill memory', { events: [make('drill-cleared', 'needed')] });
  const work = C.claimConfig(rules);
  if (!work.ok || !work.write) return result('revert owed, cannot claim the regression', { reason });
  const expired = ['failed', 'reverting'].includes(item.state) && now >= owedAt(item) + work.max_work_seconds * 1000;
  const escalateExpired = () => {
    const why = `the lane could not confirm a revert merge within its ${work.max_work_seconds}s work limit`;
    return result('night stopped: revert needs a person', { reason: why,
      events: [make('escalated', 'escalated', {}, { class: 'revert-time-box', reason: why })] });
  };
  const target = L.revertTarget(M.REPO, targetPr, run);
  if (!target || target.sha !== anchor.sha) return expired ? escalateExpired() : result('revert owed: the exact squash commit could not be established', { reason });
  if (allPending.length > 1 && !expired) return result('multiple reverts owed: needs a person');
  if (item.state === 'done') return result('revert owed (drill)', { reason, events: [make('drill-requested', 'failed')] });
  const found = M.findRevert({ target, run, rules, recordedPr: anchor.revert_pr });
  if (found.why) return expired ? escalateExpired() : result('revert owed: ' + found.why, { reason });
  const pull = found.pull;
  const revertEvent = (type, to, evidence = {}, extra = {}) => make(type, to,
    { revert_pr: pull?.number, revert_branch: L.revertBranch(target.pr), ...evidence }, extra);
  if (anchor.revert_pr && pull?.number !== anchor.revert_pr) return result('revert owed: the recorded revert PR could not be read');
  const landed = p => {
    const merged = L.revertEvidence(M.REPO, found.branch, p?.merge_commit_sha, run, target);
    if (p?.merged !== true || !merged || !L.onMain(M.REPO, p.merge_commit_sha, run) || !L.exactInverse(target, merged.before, merged.after) ||
      !Number.isFinite(Date.parse(p.merged_at))) return result('revert merge reported, but its inverse or merge time could not be proved');
    const actor = H.actorOf(p.merged_by?.login, H.historyConfig(rules));
    if (!actor || !['shepherd', 'hand', 'person'].includes(actor.kind)) return result('revert merged by an unreadable actor');
    const mergedAt = new Date(Math.max(Date.parse(p.merged_at), Date.parse(item.observed_at))).toISOString();
    return result('night stopped after revert', { revert_pr: p.number, events: [
      revertEvent('revert-merged', 'reverted_unverified', { revert_commit: p.merge_commit_sha }, {
        at: mergedAt, actor: actor.kind === 'shepherd' ? { kind: 'lane' } : actor,
      }),
    ] });
  };
  if (pull?.merged === true && item.state === 'reverting') return landed(pull);
  if (pull?.merged === true && item.state === 'failed') return result('revert PR merged: recording its opening first', {
    revert_pr: pull.number, events: [revertEvent('revert-opened', 'reverting')],
  });
  if (pull && pull.state !== 'open' && pull.merged !== true) return result('revert PR was closed: needs a person', { revert_pr: pull.number,
    events: [make('escalated', 'escalated', {}, { class: 'revert-pr-closed', reason: 'the revert PR was closed before merging' })] });
  if (expired) return escalateExpired();
  if (!token?.can_merge) return result('revert owed: the lane token cannot merge', { reason: token?.why });
  if (!claimDeps) return result('revert owed: regression claim is unreadable');
  // The original lane squash was established from GitHub and agrees with the
  // immutable anchor replayed from upgrade-ledger. A fresh verdict or a drill
  // cannot use this authority.
  const owedRevert = !isDrill && ['failed', 'reverting'].includes(item.state) ? { pr: anchor.pr, sha: anchor.sha } : null;
  const control = M.readPause(rules, run);
  if (!control || (control.pause && !owedRevert)) return result('revert held by pause control', { reason: M.pauseRefusal(control, 'before the regression claim') });
  const rec = { pr: targetPr, item: item.id, name: history.items.get(item.id).desc?.name,
    verdict: 'failed', attribution: 'own-regression', failing: fresh?.failing || [] };
  const ce = L.revertScope(target.paths, rules);
  let scope = null, objects = [];
  if (ce.cluster_effect === 'immediate') {
    const ks = M.readKubeList(run, ['kustomizations.kustomize.toolkit.fluxcd.io', '-A']);
    const hr = M.readKubeList(run, ['helmreleases.helm.toolkit.fluxcd.io', '-A']);
    scope = M.settleScope(ce, ks, hr);
    if (scope.unreadable || !scope.own.length) return result('revert owed: the regression target scope is unreadable');
    const w = V.workloadsOf(scope, ks, hr);
    if (w.unread.length) return result('revert owed: the regression workloads are unreadable');
    rec.scope = { own: scope.own, hr: w.helmreleases };
    rec.workloads = w.workloads.map(w => `${w.kind} ${w.ns}/${w.name}`);
    objects = activityScope(scope, w.workloads, w.helmreleases);
  }
  let refusal = C.revertClaimRefusal(claimDeps.read(), rec, null, clock());
  if (refusal) return result('revert held by claim', { reason: refusal.why, claim_holder: refusal.holder });
  const claim = C.claimStep({ rec, live: true, now: clock(), work, deps: claimDeps });
  if (!claim.revert_allowed) return result('revert held by claim', { claim, reason: claim.why, claim_holder: claim.holder });
  const authorize = () => {
    refusal = C.revertClaimRefusal(claimDeps.read(), rec, claim, clock());
    return refusal?.why ?? null;
  };
  if (item.state === 'failed') {
    const opened = pull ? { outcome: 'found', pull, record: found.record, writes: 0 } : open({ mode, target, token, run, env, rules, authorize, owedRevert });
    const evidence = { revert_pr: opened.pull?.number, revert_branch: L.revertBranch(target.pr) };
    return result(opened.pull ? 'revert PR open' : opened.outcome, {
      reason: opened.why || reason, claim, claim_holder: refusal?.holder ?? claim.holder, writes: opened.writes, revert_pr: opened.pull?.number, record: opened.record,
      events: opened.pull ? [make('revert-opened', 'reverting', evidence)] : opened.denied ? [make('escalated', 'escalated', {}, { class: 'revert-write-denied', reason: opened.why })] : [],
    });
  }
  const subject = { pr: pull.number, head: pull.head.sha, class: 'lane-revert', chosen: true, revert: target, scope };
  const args = { mode, subject, rules, run, env, clock, token, holder, takeAllowed: write,
    tickStartedAt: now, authorizeRevert: authorize, owedRevert, windowOpen: t => inWindow(t, rules.night.timezone, '01:00', rules.night.verify_only_until_local) };
  const step = activity && scope ? activity.merge(args, { action: 'rollback', pr: target.pr, head: subject.head, original_merge: target.sha, scope: objects }) : mergeStep(args);
  if (step.verdict.verdict === 'merged') {
    return { ...landed(M.readPull(M.REPO, pull.number, run)), step, subject, claim, record: found.record };
  }
  const denied = step.verdict.merge_denied === true;
  return result(denied ? 'revert merge denied: needs a person' : 'revert merge held', { step, subject, claim,
    claim_holder: refusal?.holder ?? claim.holder, revert_pr: pull.number, record: found.record,
    events: denied ? [make('escalated', 'escalated', {}, { class: 'revert-write-denied', reason: 'GitHub refused the revert merge' })] : [],
  });
}

async function tick() {
  const rules = L.loadRules(process.env.UPGRADE_RULES || join(HERE, 'upgrade-rules.json'));
  // UPGRADE_NIGHT_NOW (ISO time) pins the clock for a local read-only run (refused above with
  // --write-state or in live mode); the CronJob never sets it.
  const pinned = Date.parse(process.env.UPGRADE_NIGHT_NOW || '');
  const now = Number.isFinite(pinned) ? pinned : Date.now();
  const clock = () => (Number.isFinite(pinned) ? pinned : Date.now());
  const night = rules.night;
  const maxAge = night.backup_rule.max_age_hours * 3600e3;
  const backupWin = backupWindow(now, night);
  const backupRule = 'Per source: the newest successful VolSync sync or completed CNPG Backup must cover the most recent scheduled run and every run due through the configured merge-window end, and be no older than 24 hours. Read each source schedule in its corroborated time zone; CNPG uses lastScheduleTime and its own completed Backup creationTimestamp, never instance startedAt/stoppedAt.';
  const token = tokenPerms();
  log(`upgrade-night ${MODE}: token permissions: ${token.readable ? token.names.join(', ') : 'unreadable'} (as requested by mint-token, ${permFile}); ${token.can_merge ? 'can merge' : `cannot merge: ${token.why}`}`);
  if (MODE === 'live') log(`upgrade-night live: class allowlist: ${LIVE.classes.length ? LIVE.classes.join(', ') : 'empty, so this tick merges nothing'}`);
  const cms = kget(['configmaps', '-n', night.namespace]);
  const cm = name => (cms?.items || []).find(c => c.metadata?.name === name) || null;
  // A failed namespace-wide list also loses work-order evidence. Try the named
  // control read independently. Its failure or malformed data permits no write.
  const named = cms ? null : M.readNamedConfigMap(night.state_configmap, run);
  const stateCm = cms ? cm(night.state_configmap) : named?.cm;
  const control = cms || named ? M.pauseState(stateCm) : null;
  const hold = M.pauseRefusal(control, 'at the start of the tick');
  if (!control) {
    log(`ERROR upgrade-night: ${hold}`);
    logTickEvidence({ mode: MODE, at: new Date(now).toISOString(), error: hold }, { state: 'not written', exit: 1 });
    return 1;
  }
  if (hold) log(`upgrade-night: PAUSED; ${hold}`);

  let H = null, snapshot = null, savedHistory = null, history = null, historyItems = [];
  try {
    H = await import('./upgrade-history.mjs');
    snapshot = H.readReplay(run);
    if (snapshot) { savedHistory = snapshot.saved; history = snapshot.history; historyItems = H.historyItems(savedHistory.doc); }
  } catch (e) { log(`ERROR upgrade-night: reading revert history: ${M.publicDetail(e.message)}`); }

  const activity = activityTracker({ rules, run, clock, write: WRITE_STATE, stateVersion: stateCm?.metadata?.resourceVersion ?? null });
  const existingActivity = stateCm?.data?.activity ? activity.prune(stateCm, savedHistory?.doc, history) : null;
  const outstanding = owedItems(history);
  const pendingPilot = H?.pilotSlot(savedHistory?.doc).slot?.state === 'reserved';
  if (control?.pause && !outstanding?.length && !pendingPilot) {
    const at = new Date(now).toISOString();
    const owed_work = { ...M.owedWork({ mode: MODE, paused: true }), outstanding, control: 'paused' };
    const error = outstanding ? null : 'paused with unreadable history: owed verification and rollback are unknown';
    const summary = { mode: MODE, at, owed_work, activity: existingActivity, would_merge: null, why_none: hold, github_writes: 0, github_writes_by_kind: githubWritesByKind(), ...(error ? { error } : {}) };
    if (error) log(`ERROR upgrade-night: ${error}`);
    const { table = '', records = '[]' } = stateCm?.data || {};
    const ok = !WRITE_STATE || writeLaneState(stateManifest({ mode: MODE, updated: at, summary: JSON.stringify(summary), table, records })).ok;
    const code = !ok || activity.failed ? 2 : error ? 1 : 0;
    logTickEvidence(summary, { state: !WRITE_STATE ? 'not written (local run)' : ok ? 'written' : 'failed', exit: code });
    return code;
  }

  let holdRules = null;
  if (!control.pause) {
    try { holdRules = L.fetchHoldRules(REPO, run); }
    catch { log('ERROR upgrade-night: .renovate/holds.json5 could not be read'); }
  }
  const nums = control?.pause ? [] : L.listRenovatePrs(REPO, rules, run);
  const factsByPr = new Map(); // story 549: the record comments and the retry box of each PR
  const records = nums.map(n => {
    try { const f = L.gatherFacts(REPO, n, run, rules); factsByPr.set(n, f); return L.classify(f, rules, { now, holdRules, historyItems }); }
    catch (e) { return { schema: 'haynes.upgrade-lane/v1', pr: n, lane: 'BLOCKED', class: 'facts-incomplete', reason: `read failed: ${e.message}`, update_type: 'unknown', rules: [], checks: {}, targets: [] }; }
  });

  // STORY 549: the retry ledger (data.retry_ledger) and each record's retry state, before
  // the gates: a failure on the head that follows a retry changes the record's class.
  const rcfg = M.retryConfig(rules);
  const lg = !cms ? { ok: false, ledger: null, why: 'unreadable: configmaps in upgrade-agent (the retry ledger)' } : M.parseLedger(stateCm?.data?.retry_ledger);
  const ledger = lg.ok && !hold ? M.pruneLedger(lg.ledger, nums, now) : null;
  const ledgerBefore = JSON.stringify(lg.ledger);
  const eligibleSet = new Set();
  for (const r of records) {
    const f = factsByPr.get(r.pr);
    const a = !rcfg.ok ? { field: { state: 'unreadable', why: rcfg.why, count_7d: null, limits: {}, history: [] }, eligible: false, block: null, update: null }
      : M.retryAssess({ rec: r, box: f?.retry_box ?? null, entries: ledger ? (ledger.retries[String(r.pr)] || []) : null, cfg: rcfg, now });
    if (ledger && a.update) M.applyRetryUpdate(ledger.retries[String(r.pr)], a.update);
    const rollbackBlocked = ['reverted', 'revert-failed'].includes(r.class);
    if (a.block && !rollbackBlocked) { r.class = a.block.class; r.reason = a.block.reason; r.findings = [...(r.findings || []), `BLOCKED/${a.block.class}: ${a.block.reason}`]; }
    r.retry = a.field;
    if (a.eligible && !rollbackBlocked) eligibleSet.add(r.pr);
  }
  // the PR-write phase below tries them in PR order; the cap counts box writes, not PRs tried
  const retryEligible = records.filter(r => eligibleSet.has(r.pr)).sort((a, b) => a.pr - b.pr);

  const lanes = records.filter(r => r.lane === 'LANE-A');
  const cluster = lanes.some(r => r.cluster_effect === 'immediate');
  const cf = cluster ? {
    ks: kget(['kustomizations.kustomize.toolkit.fluxcd.io', '-A']), hr: kget(['helmreleases.helm.toolkit.fluxcd.io', '-A']),
    rs: kget(['replicationsources.volsync.backube', '-A']), backups: kget(['backups.postgresql.cnpg.io', '-A']),
    schedules: kget(['scheduledbackups.postgresql.cnpg.io', '-A']), ceph: kget(['cephclusters.ceph.rook.io', '-A']),
  } : {};
  const prom = cluster ? await httpGetJson(`${PROM}/api/v1/query?query=${encodeURIComponent('ALERTS{alertstate="firing",severity="critical"}')}`) : null;
  const alerts = Array.isArray(prom?.data?.result) ? prom.data.result.map(r => r.metric || {}) : null;
  const alertScope = rules.alert_scope || {};
  const nsOf = m => m.namespace || m[alertScope.flux_object?.namespace_label] || '(cluster)';
  const alertNs = alerts ? [...new Set(alerts.map(nsOf))] : null;
  const ceph = (cf.ceph?.items || []).map(c => c.status?.ceph?.health || 'unknown').join(',') || 'unknown';
  // Share the initial controller snapshot. Merge preflight deliberately refreshes
  // facts under the lock; caching that re-read would weaken the settle gate.
  const settleFacts = cluster ? M.readSettleFacts(REPO, rules, run) : null;
  const nsCache = new Map();
  const readNs = (ns, get) => ({ pods: get(['pods', '-n', ns]), cronjobs: get(['cronjobs', '-n', ns]), jobs: get(['jobs', '-n', ns]), ...M.controllersIn(settleFacts?.controllers, ns), pvcs: get(['persistentvolumeclaims', '-n', ns]) });
  const nsFacts = ns => { if (!nsCache.has(ns)) nsCache.set(ns, readNs(ns, kget)); return nsCache.get(ns); };
  const win = inWindow(now, night.timezone, night.merge_window_local.first, night.merge_window_local.last);
  const scopes = new Map();
  const orders = cm(night.work_orders_configmap);
  const orderBad = [], claimed = [];
  for (const [k, v] of Object.entries(orders?.data || {})) { try { if (JSON.parse(v).status === 'claimed') claimed.push(k); } catch { orderBad.push(k); } }
  const flagged = new Set();

  for (const r of lanes) {
    const blockers = [];
    const backup = [];
    let hasState = false;
    let scope = { namespaces: [], chain: [], blocking: [] };
    let alertView = { unrelated: [], cluster: [] };
    if (!cms) blockers.push('unreadable: configmaps in upgrade-agent (work orders, pause)');
    if (orderBad.length) blockers.push(`unreadable: work order ${orderBad.join(', ')}`);
    if (claimed.length) blockers.push(`work order claimed: ${claimed.join(', ')}`);
    if ((r.checks?.stale || []).length) blockers.push(`checks older than ${rules.check_max_age_days}d need a Renovate retry first`);
    // R7: a main commit to one of the PR's files that is newer than the head's checks
    {
      const files = r.files || [], ref = r.checks?.reference_time;
      if (!files.length) blockers.push('unreadable: the PR files to compare with main');
      else if (!ref) blockers.push("unreadable: when the head's checks ran (needed to compare them with main)");
      else {
        const st = L.checksPredateMain(ref, files, L.mainCommitsTouching(REPO, files, ref, run));
        r.checks.main_newer = st.newer;
        if (st.unreadable.length) blockers.push(`unreadable: main commits since the head's checks for ${st.unreadable.join(', ')}`);
        if (st.newer.length) blockers.push(`checks predate main: ${st.newer.slice(0, 3).map(c => `${c.path} changed by ${String(c.sha).slice(0, 8)} at ${c.at}`).join('; ')}${st.newer.length > 3 ? ` (+${st.newer.length - 3})` : ''}, after the head's checks (${ref}); needs a Renovate rebase first`);
      }
    }
    if (r.cluster_effect === 'immediate') {
      for (const [what, v] of [['kustomizations', cf.ks], ['helmreleases', cf.hr], ['replicationsources', cf.rs], ['CNPG backups', cf.backups], ['CNPG scheduledbackups', cf.schedules]]) if (!v) blockers.push(`unreadable: ${what}`);
      const mine = cf.ks ? r.targets.flatMap(t => { const k = kustomizationsFor(t, cf.ks); if (!k.length) blockers.push(`target-unmapped: no Kustomization applies ${t}`); return k; }) : [];
      if (cf.ks && cf.hr) {
        scope = fluxScope(mine, cf.ks, cf.hr);
        if (scope.blocking.length) blockers.push(`Flux NotReady in scope: ${scope.blocking.slice(0, 5).join(', ')}`);
        scope.blocking.forEach(b => flagged.add(b));
      }
      for (const k of mine) {
        const f = nsFacts(k.spec?.targetNamespace || k.metadata.namespace);
        if (!f.pods || !f.cronjobs) { blockers.push(`unreadable: pods/cronjobs in ${k.spec?.targetNamespace || k.metadata.namespace}`); continue; }
        const unread = [['persistentvolumeclaims', f.pvcs], ['statefulsets', f.statefulsets], ['deployments', f.deployments]].filter(([, list]) => !Array.isArray(list?.items));
        for (const [what] of unread) blockers.push(`unreadable: ${what} in ${k.spec?.targetNamespace || k.metadata.namespace}`);
        if (unread.length || !cf.rs) continue;
        const ev = stateEvidence(k, cf.hr, cf.rs, f.pods, f.cronjobs, f, f.pvcs);
        hasState ||= ev.sources.length > 0 || ev.evidence.length > 0;
        for (const s of ev.sources) backup.push({ target: ev.ks, ...volsyncFresh(s, now, maxAge, backupWin) });
        if (!ev.sources.length && ev.evidence.length) blockers.push(`backup-unmatched: ${ev.ks} has durable state (${ev.evidence.join('; ')}) and no ReplicationSource applied by it`);
      }
      if (cf.backups && cf.schedules) for (const c of rules.cnpg_clients) {
        // a namespace-level target (a shared component's consumer) covers the clients below it
        if (!r.targets.some(t => c.paths.some(g => L.matchGlob(`${t}/x`, g) || g.startsWith(t + '/')))) continue;
        backup.push({ target: c.cluster, ...cnpgFresh(c.cluster, cf.schedules.items, cf.backups.items, now, maxAge, backupWin) });
      }
      for (const b of backup.filter(x => !x.pass)) blockers.push(b.blocker || `backup not fresh: ${b.name} (${b.why})`);
      if (/HEALTH_ERR|unknown/.test(ceph)) blockers.push(cf.ceph ? `Ceph ${ceph}` : 'unreadable: cephclusters');
      if (!alerts) blockers.push('unreadable: critical alerts (Prometheus)');
      else if (cf.ks && cf.hr) {
        // R5: only alerts that belong to the target block (alert_scope in upgrade-rules.json)
        const g = alertGate(alerts, scope, r.cluster_wide || [], nsFacts, cf.ks, cf.hr, alertScope);
        blockers.push(...g.blockers);
        alertView = { unrelated: g.unrelated, cluster: g.cluster };
      }
    }
    let settleRec = { applicable: false, why: 'no immediate cluster effect: nothing in the cluster changes now' };
    if (r.cluster_effect === 'immediate') {
      const sc = M.settleScope(r, cf.ks, cf.hr);
      scopes.set(r.pr, sc);
      const sv = M.settleVerdict(settleFacts, sc, rules);
      blockers.push(...sv.blockers.map(b => `settle gate: ${b}`));
      settleRec = M.settleBrief(sv);
    }
    if (!win.open) blockers.push(`outside the merge window (${night.merge_window_local.first}-${night.merge_window_local.last} ${night.timezone}, now ${win.local})`);
    r.backup = { rule: backupRule, targets: backup, stateful: hasState || backup.length > 0 };
    r.gates = { namespaces: scope.namespaces, blockers, alerts_not_blocking: alertView, settle: settleRec, would_be_eligible: blockers.length === 0 };
  }

  const fluxWarnings = cluster ? [...(cf.ks?.items || []).filter(isNotReady).map(k => `Kustomization ${ksId(k)}`), ...(cf.hr?.items || []).filter(isNotReady).map(h => `HelmRelease ${h.metadata.namespace}/${h.metadata.name}`)].filter(x => !flagged.has(x)) : [];
  const effOrder = { none: 0, delayed: 1, immediate: 2 };
  const order = (a, b) => (effOrder[a.cluster_effect] - effOrder[b.cluster_effect]) || (a.backup.stateful - b.backup.stateful) || (a.pr - b.pr);
  const eligible = lanes.filter(r => r.gates.would_be_eligible).sort(order);
  const holder = `upgrade-night/${process.env.HOSTNAME || 'local'}/${randomBytes(4).toString('hex')}`;
  const windowOpen = t => inWindow(t, night.timezone, night.merge_window_local.first, night.merge_window_local.last);
  const pilotOpen = M.pilotWindow(windowOpen);

  // OP1604: a reviewed file in git may release the lane from one merge; a bad one stops nothing else
  let R = null, rel = null;
  try {
    R = await import('./night-release.mjs');
    rel = R.planRelease({ text: readFileSync(join(HERE, 'night-release.json'), 'utf8'), history, doc: savedHistory?.doc, repo: REPO, run, now, rules, paused: hold });
  } catch (e) { rel = { status: 'unreadable', why: M.publicDetail(e.message) }; }

  // Judge earlier merges before selecting an upgrade. Rollback work can span ticks
  // while CI or recovery runs, so the history takes priority over the ordinary queue.
  let V = null, ver;
  try {
    V = await import('./night-verify.mjs');
    const verifyRules = hold ? { ...rules, night: { ...night, verify: { ...night.verify, practice: false } } } : rules;
    ver = await V.verifyPhase({ rules: verifyRules, run, repo: REPO, now, clock, startedAt: now, prevText: stateCm?.data?.verify ?? null,
      recoveryLive: MODE === 'live', deps: { alertSubject, nsFacts, prom: PROM, records,
        ...(settleFacts ? { controllers: settleFacts.controllers } : {}), ...(cf.ks ? { ks: cf.ks } : {}), ...(cf.hr ? { hr: cf.hr } : {}),
        ...(settleFacts && settleFacts.source !== undefined ? { source: settleFacts.source } : {}), ...(rel.status === 'check' ? { release: ctx => R.releaseFacts(rel, ctx) } : {}) } });
  } catch (e) { ver = { summary: { error: `${V ? '' : 'night-verify.mjs did not load: '}${M.publicDetail(e.message)}` }, memory: null, table: null, events: [] }; }
  let C = null, claimDeps = null, rollback = null;
  const claims = [];
  const at = new Date(now).toISOString();
  try {
    C = await import('./night-claim.mjs');
    const work = C.claimConfig(rules);
    claimDeps = C.liveDeps({ run, env: childEnv, now, prom: PROM, work, clock, startedAt: now });
    rollback = revertPhase({ mode: MODE, write: WRITE_STATE, drill: DRILL, stopped: !!hold, history, ver, V, H, C, rules, run, env: childEnv, token, clock, now, holder, claimDeps, activity,
      proveHistory: () => !!savedHistory?.rv && H.applyHistory(H.historyManifest(savedHistory.doc, savedHistory.rv), H.MANAGER, childEnv).ok });
    if (rollback?.claim) claims.push(rollback.claim);
    const failed = Object.values(ver.records || {}).filter(r => !r.recovery && r.verdict === 'failed' && r.verdict_at === at);
    for (const r of failed) {
      if (claims.some(c => c.pr === r.pr)) continue;
      claims.push(C.claimStep({ rec: r, live: false, now, work, deps: claimDeps,
        readOnlyWhy: MODE === 'live' && !r.practice && work.ok && !work.write ? 'read only: night.claim.write is off' : null }));
    }
  } catch (e) {
    log(`ERROR upgrade-night: revert or claim phase: ${M.publicDetail(e.message)}`);
    rollback ??= { stop: true, outcome: 'revert or claim phase could not finish', events: [], writes: 0 };
  }
  const noSelection = rollback?.outcome ?? hold;
  const candidate = records.find(r => r.pr === PILOT?.pr);
  const pilot = { pin: PILOT, blockers: [], leaf: null, app: null };
  let pilotGuard = null;
  if (noSelection) pilot.blockers.push(noSelection);
  else {
    const reason = pilotRecordRefusal(candidate, PILOT) ?? M.pilotNightRefusal(PILOT_NIGHT, now, rules.night.timezone) ?? pilotOpen(now).why;
    if (reason) pilot.blockers.push(reason);
    else {
      pilot.blockers.push(...candidate.gates.blockers);
      try {
        const proof = await assessPilot({ rec: candidate, scope: scopes.get(candidate.pr), initial: { ...cf, controllers: settleFacts?.controllers }, nsFacts,
          snapshot, V, H, C, rules, run, clock, startedAt: now, token, claimDeps, write: WRITE_STATE, liveClasses: LIVE.classes, verifier: ver.summary, memory: ver.memory,
          facts: factsByPr.get(candidate.pr), holdRules });
        pilot.blockers.push(...proof.blockers);
        pilot.leaf = proof.leaf; pilot.app = proof.app; pilotGuard = proof.guard;
      } catch (e) { pilot.blockers.push(`pilot preflight failed: ${M.publicDetail(e.message)}`); }
    }
  }
  const ordinaryPick = MODE === 'live' ? (pilotGuard && !pilot.blockers.length ? candidate : null) : eligible[0] ?? null;
  const pick = hold || rollback?.stop ? null : ordinaryPick;
  const nearest = !rollback?.stop && !pick && MODE === 'dryrun' ? [...lanes].sort(order)[0] || null : null;
  const subjectRec = pick || nearest;
  const subject = rollback?.subject ?? (subjectRec ? { pr: subjectRec.pr, head: subjectRec.head, class: subjectRec.class, chosen: !!pick,
    scope: subjectRec.cluster_effect === 'immediate' ? (scopes.get(subjectRec.pr) ?? { unreadable: 'the target scope (not computed)' }) : null } : null);
  let proposedActivity = null;
  if (!noSelection && MODE === 'live' && WRITE_STATE && token.can_merge && pick?.backup.stateful &&
      pick.cluster_effect === 'immediate' && LIVE.classes.includes(pick.class)) {
    const workloads = V?.workloadsOf(subject.scope, cf.ks, cf.hr);
    proposedActivity = { action: 'upgrade', pr: subject.pr, head: subject.head, original_merge: null,
      scope: activityScope(subject.scope, workloads?.workloads || [], workloads?.helmreleases || []) };
  }
  const stepHold = noSelection ?? (MODE === 'live' && !pick ? pilot.blockers[0] : null);
  const step = rollback?.step ?? (stepHold
    ? { lock: { configmap: `${M.LOCK.namespace}/${M.LOCK.name}`, outcome: 'not-taken', why: stepHold }, verdict: { verdict: 'not-run', why: stepHold } }
    : activity.merge({ mode: MODE, subject, rules, run, env: childEnv, clock, liveClasses: LIVE.classes, token, holder, takeAllowed: WRITE_STATE, windowOpen: MODE === 'live' && pick ? pilotOpen : windowOpen, tickStartedAt: now,
      pilot: MODE === 'live' && pick ? pilotGuard : null }, proposedActivity));
  const verdict = step.verdict;
  // OP1544: in dry-run, which lane-A PRs the live pilot rule would accept (read-only, bounded;
  // summary.pilot_shadow). It runs after the merge step, so it cannot age the step's gates or
  // hold the lock. Live mode does not run it. Its failure is recorded, never raised.
  const shadow = MODE === 'dryrun' ? await safePilotShadow({ lanes: [...lanes].sort(order), scopes, initial: { ...cf, controllers: settleFacts?.controllers }, nsFacts: (ns, get) => nsCache.get(ns) ?? readNs(ns, get), snapshot, V, H, C, rules, run, clock, token,
    write: WRITE_STATE, liveClasses: LIVE.classes, verifier: ver.summary, memory: ver.memory, factsByPr, holdRules, stop: noSelection ?? null,
    step, startedAt: now, windowOpen }) : null;
  // OP556: what this run says about the pilot, for the morning message of its one night. late:
  // the run began in the pilot's time and ran past it, so its answer is about the clock.
  const pilotNight = MODE === 'live' && PILOT && !M.pilotNightRefusal(PILOT_NIGHT, now, night.timezone) ? { pr: PILOT.pr, name: candidate?.package ?? null, in_time: pilotOpen(now).open,
    late: !!pick && !pilotOpen(clock()).open, why: pilot.blockers[0] ?? [...(verdict.pr_refusals || []), ...(verdict.lane_refusals || [])][0] ?? verdict.why ?? verdict.merge_call ?? null } : undefined;
  const { step: _step, subject: _subject, events: revertEvents = [], ...revert } = rollback ?? {};
  if (rollback) log(`upgrade-night ${MODE}: revert: ${revert.outcome}${revert.pr ? ` for #${revert.pr}` : ''}`);
  const counts = Object.fromEntries(L.LANES.map(l => [l, records.filter(r => r.lane === l).length]));
  const summary = {
    mode: MODE, at: new Date(now).toISOString(), repo: REPO, window: { ...win, tz: night.timezone },
    backup_rule: backupRule,
    baseline: { ceph: cluster ? ceph : 'not needed', alerts_read: cluster ? alertNs !== null : 'not needed', critical_alert_namespaces: alertNs ?? [],
      critical_alerts: (alerts || []).map(m => `${m.alertname || '(unnamed)'} @ ${nsOf(m)}${(alertScope.subject_labels || []).filter(k => m[k]).slice(0, 1).map(k => ` ${k}=${m[k]}`).join('')}`).slice(0, 40),
      flux_warnings: fluxWarnings },
    token_permissions: { names: token.names, can_merge: token.can_merge, why: token.why },
    live_classes: LIVE.classes, pilot,
    settle: settleFacts ? { read: true, source_revision: settleFacts.source?.status?.artifact?.revision ?? null, unapplied_complete: !!settleFacts.range?.complete, unapplied_why: settleFacts.range?.why ?? null,
      unapplied_commits: (settleFacts.range?.commits || []).map(c => ({ sha: c.sha, pr: c.pr, subject: c.subject })).slice(0, 20) } : { read: false, why: 'no lane-A candidate with an immediate cluster effect' },
    change_lock: step.lock, merge_step: verdict, merge_step_settle: step.settle || null, merge_step_shepherd_jobs: step.shepherd_jobs || null, owed_work: { ...M.owedWork({ mode: MODE, paused: !!control?.pause, revert: rollback ? { pr: revert.pr, outcome: revert.outcome } : null }), outstanding },
    revert: rollback ? revert : null, verify: ver.summary, claims, activity: null,
    work_orders_claimed: claimed, counts, lane_a_candidates: lanes.map(r => r.pr),
    would_merge: pick ? { pr: pick.pr, head: pick.head, class: pick.class, reason: MODE === 'live' ? `LIVE: merge step ${verdict.verdict}` : 'DRY-RUN: nothing was merged' } : null,
    why_none: pick ? null : noSelection ?? (MODE === 'live' ? pilot.blockers[0] : lanes.length ? 'every lane-A candidate has a blocker (see records[].gates.blockers)' : 'no lane-A candidate'),
  };
  // OP1544: a dry run's would_merge is the live rule (the pilot shadow); the broad class
  // comparison it reported before moves to would_merge_broad and why_none_broad, and still
  // picks the PR the dry-run merge step rehearses (summary.merge_step).
  if (MODE === 'dryrun') {
    const qualifying = new Set((shadow?.prs || []).filter(x => x.qualifies).map(x => x.pr));
    const livePick = !noSelection && !rollback?.stop && shadow?.prs && !shadow.lane.tick.length ? lanes.filter(r => qualifying.has(r.pr)).sort(order)[0] ?? null : null;
    summary.would_merge_broad = summary.would_merge;
    summary.why_none_broad = summary.why_none;
    summary.would_merge = livePick ? { pr: livePick.pr, head: livePick.head, class: livePick.class, live_class: M.PILOT_CLASS,
      reason: `DRY-RUN: the live rule would accept it once pinned and switched on; not checked: ${NOT_CHECKED.join('; ')}; nothing was merged` } : null;
    const unchecked = (shadow?.lane?.unchecked?.length ?? 0) + (shadow?.lane?.omitted ?? 0);
    summary.why_none = livePick ? null : noSelection ?? (shadow?.lane?.error ? 'the pilot shadow did not finish (see pilot_shadow_lane.error)'
      : shadow?.lane?.tick?.[0] ?? (!lanes.length ? 'no lane-A candidate'
        : unchecked ? `no lane-A PR that was checked passes the live rule; ${unchecked} of ${lanes.length} not checked this tick (see pilot_shadow_lane.unchecked)` : 'no lane-A PR passes the live rule (see pilot_shadow)'));
    summary.pilot_shadow = shadow?.prs ?? null;
    summary.pilot_shadow_lane = shadow?.lane ?? null;
  }
  for (const r of records) { r.updated = summary.at; r.preapproval = {}; r.schedule = {}; r.last_attempt = {}; }
  if (subjectRec) subjectRec.last_attempt = { at: summary.at, mode: MODE, chosen: subject.chosen, verdict: verdict.verdict, pr_refusals: verdict.pr_refusals || [], lane_refusals: verdict.lane_refusals || [], merge_call: verdict.merge_call || null };

  log(`${ver.summary.error ? 'ERROR ' : ''}upgrade-night ${MODE}: verifier: ${V && !ver.summary.error ? V.verifyLine(ver.summary) : `FAILED: ${ver.summary.error}`}`);
  log(`upgrade-night ${MODE}: claims: ${claims.length ? C.claimLine(claims) : 'no failed verdict this tick'}`);

  // Story 593's resourceVersion write advances the recovery state. If it conflicts,
  // the next tick rereads the exact branch/PR and derives the same transition.
  let hist;
  const planned = MODE === 'live' ? [...(ver.events || []), ...revertEvents] : [];
  // A drill request is permission to start only while the control still reads open.
  // Keep recording already observed real outcomes if a pause arrived during the tick.
  const keepDrill = !planned.some(e => e.drill && e.type === 'drill-requested') ||
    (!hold && !M.pauseRefusal(M.readPause(rules, run), 'before recording a drill request'));
  const verifyEvents = planned.filter(e => !e.drill || (!hold && (e.type !== 'drill-requested' || keepDrill)));
  // This paused tick did not list the queue. Do not use an empty list as
  // evidence that the ledger's prior open carriers have all left the queue.
  const openPrs = control.pause && history ? [...new Set([...history.items.values()]
    .filter(s => H.OPEN.includes(s.item.state)).map(s => s.item.carrier?.pr).filter(Number.isInteger))] : nums;
  if (rel.status === 'check') {
    try { rel = R.decideRelease(rel, ver.release ?? null, { repo: REPO, at, mode: MODE, write: WRITE_STATE, unread: ver.summary.error ?? ver.summary.why_not }); }
    catch (e) { rel = { item: rel.item, pr: rel.pr, status: 'waits', why: `the check failed: ${M.publicDetail(e.message)}` }; }
  }
  try {
    hist = H.historyPhase({ rules, run, env: childEnv, repo: REPO, at, records, openPrs,
      verdict: rollback ? null : verdict, write: WRITE_STATE, verifyEvents: [...verifyEvents, ...(rel.event ? [rel.event] : [])], clock, startedAt: now,
      reconcilePilot: MODE === 'live' && WRITE_STATE && night.verify.write_history_events === true });
  } catch (e) { hist = { summary: { error: M.publicDetail(e.message), written: false, write: 'failed' }, terminals: [] }; }
  if (rollback && MODE === 'live' && revertEvents.length && !['written', 'not-needed'].includes(hist.summary.write) && !hist.summary.written) {
    summary.revert.reason = `${revert.outcome}; ${hist.summary.why_not || 'history write could not be confirmed'}`;
    summary.revert.outcome = 'revert owed, cannot write history';
  }
  const replay = hist.ctx?.doc ? H.replay(hist.ctx.doc) : history;
  try {
    rel = R?.settleRelease(rel, hist) ?? rel;
    const holding = R && replay && !replay.errors.length ? R.releasable(replay, hist.ctx?.doc ?? savedHistory.doc) : [];
    for (const l of R ? R.releaseLines(rel, holding) : [`release: FILE UNREADABLE: ${rel.why}; nothing written`]) log(`upgrade-night ${MODE}: ${l}`);
  } catch (e) { log(`ERROR upgrade-night ${MODE}: release: ${M.publicDetail(e.message)}`); }
  if (rel.status !== 'none') summary.release = { status: rel.status, pr: rel.pr, item: rel.item, why: rel.why };
  if (replay && !replay.errors.length) summary.owed_work.outstanding = owedItems(replay);
  if (C && claimDeps && rules.night.claim.write && MODE === 'live' && WRITE_STATE) {
    if (replay && !replay.errors.length) {
      const items = hold ? new Map([...replay.items].filter(([, s]) => !isDrillAttempt(s.item))) : replay.items;
      const updates = C.syncRevertClaims(items, clock(), claimDeps);
      if (updates.length) summary.revert_claim_updates = updates;
    }
  }
  summary.history = hist.summary;
  const terminalOf = new Map((hist.terminals || []).map(t => [t.pr, t.terminal]));
  for (const r of records) r.terminal = terminalOf.get(r.pr) ?? null;
  const hLine = H ? H.historyLine(summary.history) : `FAILED: ${summary.history.error}`;
  const hRaw = summary.history.raw ? ` (${summary.history.raw})` : '';
  if (summary.history.error || ['failed', 'conflict', 'stuck'].includes(summary.history.write)) log(`ERROR upgrade-night ${MODE}: HISTORY NOT WRITTEN: ${hLine}${hRaw}`);
  else if (H.historyError(summary.history)) log(`ERROR upgrade-night ${MODE}: HISTORY NEEDS A PERSON: ${hLine}`);
  else log(`upgrade-night ${MODE}: history: ${hLine}`);
  delete summary.history.raw;

  // THE PR-WRITE PHASE (story 549): the retry box for at most night.retry.per_tick PRs, then
  // one record per open Renovate PR, mirrored from the records this tick writes to
  // upgrade-lane-state. Only with --write-state, a token with pull_requests:write, a readable
  // ledger with no halt, and no pause (read again here). Never a merge. A local run plans.
  const rcd = M.recordConfig(rules);
  const prWrite = M.prWriteAllowed(token);
  const activityHold = activity.failed ? 'the activity state write failed'
    : activity.foreignVersion ? 'another writer changed the lane state before the activity write; no routine PR write this tick' : null;
  let phaseWhy = !WRITE_STATE ? 'a local run (no --write-state): planned, nothing written'
    : noSelection ? noSelection : activityHold ? activityHold : !rcd.ok ? rcd.why : !prWrite.ok ? prWrite.why : !ledger ? `${lg.why}; it also holds the PR-write halt` : ledger.halt ? `halted: ${ledger.halt.why}` : null;
  if (!phaseWhy) phaseWhy = M.pauseRefusal(M.readPause(rules, run), 'before the PR writes');
  // F6/F8 (story 549 review): every ledger write carries the resourceVersion of the last
  // read or write of upgrade-lane-state, and before any GitHub write the tick proves the
  // ledger writable with one such write. A Job that overlaps this one and wrote the state
  // since makes that write fail, and this tick then writes nothing to GitHub; so does a
  // ledger that cannot be written (the halt it may need to hold would be lost).
  let ledgerRv = activity.stateVersion;
  const persistLedger = l => {
    if (!WRITE_STATE || activity.foreignVersion) return false;
    const w = writeLaneState(ledgerManifest(l, ledgerRv), LEDGER_MANAGER);
    if (w.ok && w.rv) ledgerRv = w.rv;
    return w.ok;
  };
  if (!phaseWhy && !persistLedger(ledger)) phaseWhy = 'the retry ledger could not be written at the version this tick read (another writer since, or the write was refused); no GitHub write this tick';
  const phaseLive = !phaseWhy;
  const planOnly = !WRITE_STATE; // a local run reads the facts at the write and says what it would tick
  const attempts = [];
  let stopped = null, retryWrites = 0, boxWrites = 0, preflights = 0, retryHalt = null;
  for (const r of retryEligible) {
    // F1: a PR the facts at the write refuse hands its slot to the next eligible PR; the
    // write-time reads are bounded too, so a long queue cannot spend the tick
    const deferWhy = stopped ? `not tried: ${stopped}`
      : boxWrites >= rcfg.per_tick ? `eligible, but the per-tick cap (${rcfg.per_tick} box write${rcfg.per_tick === 1 ? '' : 's'}) is used this tick`
        : preflights >= rcfg.max_preflights_per_tick ? `eligible, but the ${rcfg.max_preflights_per_tick} write-time reads allowed per tick are used` : null;
    if (deferWhy) { r.retry = { ...r.retry, state: 'deferred', why: deferWhy }; continue; }
    if (!phaseLive && !planOnly) {
      boxWrites++;
      attempts.push({ pr: r.pr, head: r.head, outcome: 'planned', why: phaseWhy });
      r.retry = { ...r.retry, state: 'selected', why: `would read the facts and tick the box: ${r.retry.why}` };
      continue;
    }
    preflights++;
    const res = M.runRetry({ cand: { pr: r.pr, head: r.head, files: r.files || [], failing: r.checks?.failing || [] }, rules, run, env: childEnv, clock, ledger, persistLedger, plan: planOnly });
    if (res.raw_detail) log(`upgrade-night ${MODE}: retry write on #${r.pr} failed: ${res.raw_detail}`);
    delete res.raw_detail;
    attempts.push(res);
    retryWrites += res.writes;
    if (res.writes > 0 || res.outcome === 'would-tick') boxWrites++;
    if (res.outcome === 'write-failed') stopped = `the retry write on #${r.pr} failed (${res.failure})`;
    if (res.halt) retryHalt = res.halt;
    const after = M.retryAssess({ rec: r, box: res.outcome === 'ticked' ? 'ticked' : factsByPr.get(r.pr)?.retry_box ?? null, entries: ledger.retries[String(r.pr)] || [], cfg: rcfg, now });
    r.retry = { ...after.field, state: res.outcome, why: res.outcome === 'ticked' ? `ticked Renovate's retry box on ${String(r.head).slice(0, 8)}${res.why ? `; ${res.why}` : ''}` : res.why };
  }
  const items = records.map(r => ({ rec: r, comments: factsByPr.get(r.pr)?.record_comments ?? null }));
  // F5: the pause is read again just before each record write
  const pauseCheck = () => M.pauseRefusal(M.readPause(rules, run), 'just before a record write');
  const prRecords = rcd.ok ? M.writePrRecords({ items, cfg: rcd, run, env: childEnv, live: phaseLive, stopped, pauseCheck })
    : { github_writes: 0, refused: records.map(r => ({ pr: r.pr, why: rcd.why })) };
  for (const line of prRecords.raw_details || []) log(`upgrade-night ${MODE}: record write failed: ${line}`);
  delete prRecords.raw_details;
  // F4: a denial (or a record written under another identity) is a stop: a durable halt
  const halt = retryHalt || prRecords.halt;
  if (halt && ledger) ledger.halt = { at: new Date(clock()).toISOString(), ...halt };
  summary.github_writes = retryWrites + (prRecords.github_writes || 0) + (rollback?.writes ?? 0);
  // OP1544: the same writes by kind; the terminal mirrors below add theirs to both
  summary.github_writes_by_kind = githubWritesByKind({ records: prRecords.github_writes || 0, retries: retryWrites, rollback: rollback?.writes ?? 0 });
  summary.pr_records = { written: phaseLive, why_not: phaseWhy, identity: rcd.author?.login ?? null, ...prRecords };
  // STORY 593 (d), after the open-PR records: the terminal mirrors on PRs that left the open
  // list, owed until the record carries the event (the history marks it). Their own stop:
  // a failure here stops only them, and a denial halts only them (meta.mirror_halt in
  // upgrade-ledger). No comment is read when the phase cannot write.
  if (H && rcd.ok && (hist.terminals || []).some(t => !nums.includes(t.pr))) {
    const owed = hist.terminals.filter(t => !nums.includes(t.pr)).map(t => t.pr);
    const notNow = !phaseLive ? phaseWhy : prRecords.stopped_by ? `not tried: ${prRecords.stopped_by}` : summary.history.mirror_halt ? `halted: ${summary.history.mirror_halt.why}` : !hist.ctx ? 'the history was not written this tick' : null;
    if (notNow) summary.history.mirrors = { owed, why_not: notNow };
    else {
      try {
        const t = H.terminalRecordItems(hist.terminals, nums, rcd, summary.at, run, REPO, H.historyConfig(rules), hist.budget, hist.ctx.doc.meta.tried?.mirror);
        const w = M.writePrRecords({ items: t.items, cfg: rcd, run, env: childEnv, live: true, stopped: null, pauseCheck, haltKey: 'meta.mirror_halt in ConfigMap upgrade-ledger (the terminal mirrors only)' });
        for (const line of w.raw_details || []) log(`upgrade-night ${MODE}: terminal record write failed: ${line}`);
        delete w.raw_details;
        const c = H.commitMirrors({ ctx: hist.ctx, terminals: hist.terminals, result: w, halt: w.halt, at: summary.at, env: childEnv, read: t.read });
        if (c.raw) log(`upgrade-night ${MODE}: marking the mirrored terminals failed: ${c.raw}`);
        delete c.raw;
        summary.github_writes += w.github_writes || 0;
        summary.github_writes_by_kind.mirrors += w.github_writes || 0;
        summary.history.mirrors = { owed, updated: w.updated, current: w.current, no_record: w.no_record, refused: w.refused, failed: w.failed, not_attempted: w.not_attempted, skipped: t.skipped, deferred: t.deferred, halt: w.halt, marked: c };
        if (w.halt) log(`ERROR upgrade-night ${MODE}: TERMINAL MIRRORS HALTED: ${w.halt.why} (the open-PR records are not affected)`);
      } catch (e) { summary.history.mirrors = { owed, error: String(e.message).slice(0, 300) }; log(`ERROR upgrade-night ${MODE}: terminal mirrors failed: ${String(e.message).slice(0, 300)}`); }
    }
  }
  // OP1544: the terminal mirrors had no log line of their own; their writes were only in the total
  const mi = summary.history?.mirrors;
  if (mi && !mi.error) {
    const prs = a => (Array.isArray(a) ? a : []).map(x => `#${x?.pr ?? x}`).join(', ');
    log(`upgrade-night ${MODE}: terminal mirrors: ${mi.why_not ? `owed ${prs(mi.owed) || 'none'}, not tried (${mi.why_not})`
      : `${summary.github_writes_by_kind.mirrors} GitHub write(s); updated ${prs(mi.updated) || 'none'}; current ${(mi.current || []).length}${(mi.failed || []).length ? `; FAILED ${prs(mi.failed)}` : ''}${(mi.refused || []).length ? `; refused ${prs(mi.refused)}` : ''}${(mi.deferred || []).length ? `; deferred ${prs(mi.deferred)}` : ''}`}`);
  }
  summary.retry = { ledger: hold || (!ledger ? lg.why : lg.absent ? 'absent (a new ledger)' : 'read'), limits: rcfg.ok ? { per_head: rcfg.per_head, per_pr: rcfg.per_pr, window_days: rcfg.window_days, per_tick: rcfg.per_tick } : rcfg.why,
    eligible: retryEligible.map(r => r.pr), tried: attempts.map(a => a.pr), attempts, github_writes: retryWrites, max_preflights_per_tick: rcfg.max_preflights_per_tick ?? null,
    by_state: Object.fromEntries([...new Set(records.map(r => r.retry?.state))].map(s => [s, records.filter(r => r.retry?.state === s).map(r => r.pr)])) };

  // THE MORNING SUMMARY (story 554): read the dashboard once for report-only pre-PR facts.
  // Preserve both published copies if this tick could not read the preceding summary.
  let morning = { ok: false, why: 'unreadable: configmaps in upgrade-agent (the prior morning summary)' };
  if (cms && !control?.pause) {
    let S = null;
    try {
      S = await import('./night-summary.mjs');
      let pendingApproval = null, awaitingSchedule = null, dashboardAt = null;
      try {
        // gh api defaults to GET with no fields. Keep failures and the issue body out of logs.
        const issue = JSON.parse(run('gh', ['api', `repos/${REPO}/issues/1`], { allowFail: true, timeoutMs: 10_000 }));
        if (issue?.number === 1 && issue.state === 'open' && !issue.pull_request
          && issue.title === 'Renovate Dashboard 🤖' && issue.user?.type === 'Bot'
          && issue.user.login === M.RENOVATE.commit_login && issue.user.id === M.RENOVATE.commit_id) {
          pendingApproval = S.parsePendingApproval(issue.body);
          awaitingSchedule = S.parseAwaitingSchedule(issue.body);
          dashboardAt = issue.updated_at ?? null;
        }
      } catch { /* Unknown dashboard evidence still allows the morning summary. */ }
      const verifyItems = ver.records ?? (() => { try { return JSON.parse(stateCm?.data?.verify || 'null')?.items ?? null; } catch { return null; } })();
      morning = S.composeMorning({ now, mode: MODE, rules, prevText: stateCm?.data?.morning ?? null, records, verify: verifyItems, doc: hist.ctx?.doc ?? null,
        historyNote: { needs_person: H ? H.historyError(summary.history) : true, line: hLine }, claims: summary.claims,
        workOrders: { inWindow: summary.window.open, claimed: summary.work_orders_claimed }, pendingApproval, awaitingSchedule, dashboardAt,
        owed: summary.owed_work.outstanding, held: heldItems(replay).map(x => ({ ...x, release: R?.releaseState(rel, x) })), pilotNight, unifi: cm('unifi-inventory')?.data ?? null,
        ...(MODE === 'dryrun' ? { pilotShadow: { prs: summary.pilot_shadow, error: summary.pilot_shadow_lane?.error ?? null } } : {}) });
    } catch (e) { morning = { ok: false, why: `${S ? '' : 'night-summary.mjs did not load: '}${String(e.message).slice(0, 300)}` }; }
  } else if (control?.pause) morning.why = 'paused: keep the preceding morning summary';
  summary.morning = morning.ok ? { night: morning.morning.night, ticks_completed: morning.morning.ticks_completed, finished: morning.morning.finished, bytes: morning.morning.bytes, lines_cut: morning.morning.lines_cut } : { error: morning.why };
  log(`${morning.ok ? '' : 'ERROR '}upgrade-night ${MODE}: morning summary: ${morning.ok ? `night ${morning.morning.night}, tick ${morning.morning.ticks_completed} at ${morning.morning.last_tick_local}${morning.morning.finished ? ' (the night\'s last)' : ''}, ${morning.morning.bytes} bytes${morning.morning.lines_cut ? `, ${morning.morning.lines_cut} line(s) cut` : ''}` : `NOT COMPOSED: ${morning.why}`}`);

  const table = L.formatTable(records);
  log(`upgrade-night ${MODE}: ${records.length} open Renovate PRs; ${JSON.stringify(counts)}`);
  const sLine = settleFacts ? `Flux at ${String(M.revisionSha(settleFacts.source?.status?.artifact?.revision) || 'unreadable').slice(0, 8)}, ${settleFacts.range?.complete ? `${settleFacts.range.commits.length} commit(s) on main not fetched yet` : `unapplied commits unreadable (${settleFacts.range?.why || 'no source revision'})`}; ${lanes.filter(r => r.cluster_effect === 'immediate').map(r => `#${r.pr} ${r.gates.settle.settled ? 'settled' : `NOT settled (${r.gates.settle.blockers.join(' | ')})`}`).join('; ')}` : 'not read (no lane-A candidate with an immediate cluster effect)';
  log(`upgrade-night ${MODE}: settle gate: ${sLine}`);
  if (step.shepherd_jobs) log(`upgrade-night ${MODE}: F4 shepherd Jobs: ${step.shepherd_jobs.readable ? (step.shepherd_jobs.active.length ? step.shepherd_jobs.why : 'none that can merge is running') : step.shepherd_jobs.why}`);
  const lk = step.lock;
  log(`upgrade-night ${MODE}: change lock ${lk.configmap}: ${lk.outcome} (before: ${lk.before?.state ?? 'not read'}${lk.before?.holder ? ` by ${lk.before.holder}` : ''}${lk.took_over_from ? `; took over ${lk.took_over_from}, phase ${lk.took_over_phase || 'unknown'}` : ''})${lk.taken_at ? ` taken_at=${lk.taken_at} expires_at=${lk.expires_at}` : ''}${lk.released_at ? ` released_at=${lk.released_at}` : ''}${lk.why ? `; ${lk.why}` : ''}`);
  const refusals = [...(verdict.pr_refusals || []), ...(verdict.lane_refusals || [])];
  // story 773: how many reads GitHub took to answer the PR's mergeability (summary.merge_step.facts.mergeable_reads)
  const reads = Number.isInteger(verdict.facts?.mergeable_reads) ? `; mergeability ${verdict.facts.mergeable}/${verdict.facts.merge_state} after ${verdict.facts.mergeable_reads} read${verdict.facts.mergeable_reads === 1 ? '' : 's'}` : '';
  const stepLine = subject ? `#${subject.pr} ${String(subject.head).slice(0, 8)} (${subject.class}${subject.chosen ? '' : ', not chosen'}): ${String(verdict.verdict).toUpperCase()}${refusals.length ? `: ${refusals.join(' | ')}` : ''}; merge call: ${verdict.merge_call || 'none'}${reads}` : `not run (${verdict.why})`;
  log(`upgrade-night ${MODE}: merge step ${stepLine}`);
  process.stdout.write(table + '\n');
  for (const r of lanes) process.stdout.write(`#${r.pr} gates: ${r.gates.blockers.length ? r.gates.blockers.join(' | ') : 'all pass'}\n`);
  if (fluxWarnings.length) process.stdout.write(`warning: Flux NotReady outside every candidate's scope: ${fluxWarnings.join(', ')}\n`);
  process.stdout.write(`settle gate: ${settleFacts ? lanes.filter(r => r.cluster_effect === 'immediate').map(r => `#${r.pr} ${r.gates.settle.settled ? 'settled' : `NOT settled (${r.gates.settle.blockers.length} blocker${r.gates.settle.blockers.length === 1 ? '' : 's'})`}`).join(', ') : 'not read'}\n`);
  process.stdout.write(`change lock: ${lk.outcome}\n`);
  process.stdout.write(`merge step: ${stepLine}\n`);
  if (MODE === 'dryrun') {
    const sw = summary.would_merge, sb = summary.would_merge_broad;
    process.stdout.write(`would merge this tick (live rule): ${sw ? `#${sw.pr} (${sw.class})` : `none (${summary.why_none})`}; broad class comparison: ${sb ? `#${sb.pr} (${sb.class})` : `none (${summary.why_none_broad})`}\n`);
    const ps = summary.pilot_shadow;
    log(`upgrade-night dryrun: pilot shadow: ${!ps ? `NOT RUN: ${summary.pilot_shadow_lane?.error ?? 'unknown'}` : `${ps.length} lane-A PR(s); qualifying ${ps.filter(x => x.qualifies).map(x => `#${x.pr}`).join(', ') || 'none'}${ps.filter(x => !x.qualifies).slice(0, 5).map(x => `; #${x.pr} ${x.first_blocker}`).join('')}; lane: ${summary.pilot_shadow_lane?.tick?.[0] ?? 'open'}`}`);
  } else process.stdout.write(`would merge this tick: ${pick ? `#${pick.pr} (${pick.class})` : `none (${summary.why_none})`}\n`);
  // story 549: what the PR-write phase did (summary.pr_records, summary.retry)
  const pr = summary.pr_records, list = a => (a || []).map(x => `#${x.pr ?? x}`).join(', ');
  const recLine = pr.written
    ? `${pr.github_writes || 0} written (created ${list(pr.created) || 'none'}; updated ${list(pr.updated) || 'none'}; demoted ${list(pr.demoted) || 'none'}), ${(pr.current || []).length} current${(pr.refused || []).length ? `, refused ${pr.refused.map(x => `#${x.pr} (${x.why})`).join('; ')}` : ''}${(pr.failed || []).length ? `, FAILED ${pr.failed.map(x => `#${x.pr} (${x.why})`).join('; ')}` : ''}${(pr.not_attempted || []).length ? `, not attempted ${list(pr.not_attempted)}` : ''}${(pr.foreign_ignored || []).length ? `; ignored marker comments by other authors on ${list(pr.foreign_ignored)}` : ''}`
    : `none written (${pr.why_not}); would create ${list(pr.would_create) || 'none'}, would update ${list(pr.would_update) || 'none'}, ${(pr.current || []).length} current${(pr.refused || []).length ? `, refused ${pr.refused.map(x => `#${x.pr} (${x.why})`).join('; ')}` : ''}`;
  log(`upgrade-night ${MODE}: PR records: ${recLine}`);
  const rt = summary.retry;
  const rtLine = `${rt.attempts.length ? rt.attempts.map(a => `#${a.pr} ${String(a.head).slice(0, 8)} ${String(a.outcome).toUpperCase()}${a.why ? ` (${a.why})` : ''}`).join('; ') : 'none attempted'}; eligible ${list(rt.eligible) || 'none'}; blocked after a retry ${list([...(rt.by_state['failed-again'] || []), ...(rt.by_state['no-new-head'] || [])]) || 'none'}; waiting for Renovate ${list(rt.by_state['waiting-for-renovate']) || 'none'}; ledger ${rt.ledger}`;
  log(`upgrade-night ${MODE}: retry: ${rtLine}`);
  const byKind = summary.github_writes_by_kind;
  log(`upgrade-night ${MODE}: GitHub writes this tick: ${summary.github_writes} (no merge in dry-run; records ${byKind.records}, retries ${byKind.retries}, mirrors ${byKind.mirrors}, rollback ${byKind.rollback})`);
  process.stdout.write(`PR records: ${recLine}\nretry: ${rtLine}\n`);
  process.stdout.write(`history: ${hLine}\n`);
  process.stdout.write(`verifier: ${V && !ver.summary.error ? V.verifyLine(ver.summary) : `FAILED: ${ver.summary.error}`}\n`);

  if (!WRITE_STATE) { log('state not written (no --write-state); this was a local run'); logTickEvidence(summary, { state: 'not written (local run)', exit: 0 }); return 0; }
  const finalState = M.readNamedConfigMap(night.state_configmap, run);
  const finalControl = finalState ? M.pauseState(finalState.cm) : null;
  if (finalControl?.pause && !summary.owed_work.paused) {
    const owed = M.owedWork({ mode: MODE, paused: true, revert: summary.owed_work.revert });
    Object.assign(summary.owed_work, owed);
  }
  summary.owed_work.control = finalControl ? (finalControl.pause ? 'paused' : 'open') : 'unreadable';
  // the ledger first (its own field manager), then the tick's state
  if (ledger && JSON.stringify(ledger) !== ledgerBefore) summary.retry.ledger_written = persistLedger(ledger);
  if (finalState?.cm?.data?.activity && finalState.cm.data.activity !== 'null') {
    const current = M.readNamedConfigMap(night.state_configmap, run)?.cm;
    if (current?.data?.activity) summary.activity = activity.prune(current, hist.ctx?.doc ?? savedHistory?.doc, replay);
  }
  const ok = writeLaneState(stateManifest({ mode: MODE, updated: summary.at, summary: JSON.stringify(summary),
    table: control?.pause ? stateCm?.data?.table ?? table : table,
    records: control?.pause ? stateCm?.data?.records ?? '[]' : JSON.stringify(records) })).ok;
  // story 554: the morning summary under its own field manager, then the delivery copy the
  // health gate's 06:30 CronJob reads (it cannot read upgrade-lane-state). Only after a state
  // write that landed: a tick whose state was refused did not complete. Guarded like the
  // verifier's below; the verifier's memory stays the last write.
  if (ok && morning?.ok) {
    try { writeLaneState(morningManifest(morning.morning), SUMMARY_MANAGER); }
    catch (e) { log(`ERROR upgrade-night ${MODE}: the morning summary was not written: ${String(e.message).slice(0, 300)}`); }
    try { writeLaneState(deliveryManifest(morning.delivery), SUMMARY_MANAGER); }
    catch (e) { log(`ERROR upgrade-night ${MODE}: the morning summary's delivery copy was not written: ${String(e.message).slice(0, 300)}`); }
  }
  // story 553 (L3 of the review of PR 4880): the verifier's memory and morning view, under
  // their own field manager, last: after the PR-write phase (the retry ledger's version check
  // sees no write before it) and after the tick's own keys. The tick's apply and its error
  // record never touch them; a verifier that failed, or kept its memory, writes nothing.
  // guarded: writeLaneState throws on a refused shape or a manifest over its budget, and a
  // throw here would reach the tick's error path, which replaces the state just written
  let verifyOK = true;
  if (ver.memory && !ver.summary.error) {
    try { verifyOK = writeLaneState(verifyManifest(ver.memory, ver.table), VERIFY_MANAGER).ok; }
    catch (e) { verifyOK = false; log(`ERROR upgrade-night ${MODE}: the verifier's memory was not written: ${String(e.message).slice(0, 300)}`); }
  }
  const code = ok && verifyOK && !activity.failed ? 0 : 2;
  logTickEvidence(summary, { state: ok ? (verifyOK ? 'written' : 'written; the verifier memory failed') : 'failed', exit: code });
  return code;
}

const stateManifest = data => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...STATE, labels: { 'app.kubernetes.io/name': 'upgrade-shepherd', 'app.kubernetes.io/component': 'upgrade-night' } }, data });
// story 549: the retry ledger, data.retry_ledger, under its own field manager, so that the
// tick's apply (which owns every other key it writes, and drops what it leaves out, as the
// error record does) never removes it.
const LEDGER_MANAGER = 'upgrade-night-ledger';
// story 553: data.verify and data.verify_table under their own field manager, like the ledger
const VERIFY_MANAGER = 'upgrade-night-verify';
const VERIFY_KEYS = Object.freeze(['verify', 'verify,verify_table']);
// story 554: data.morning (the morning summary and its facts) under its own field manager
const SUMMARY_MANAGER = 'upgrade-night-summary';
const ACTIVITY_MANAGER = 'upgrade-night-activity';
const morningManifest = m => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...STATE }, data: { morning: JSON.stringify(m) } });
const verifyManifest = (memory, table) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...STATE }, data: { verify: memory, ...(table ? { verify_table: table } : {}) } });
// rv = the resourceVersion of the last read or write of the ConfigMap: a precondition, so a
// writer that overlapped since makes this write fail (F8).
const ledgerManifest = (l, rv) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...STATE, ...(rv ? { resourceVersion: String(rv) } : {}) }, data: { retry_ledger: JSON.stringify(l) } });

// THE ONLY CLUSTER WRITE: one ConfigMap, fixed name and namespace, runtime state like
// upgrade-orphan-report (not Flux-managed). Server-side apply: no last-applied
// annotation (256 KiB cap), and keys other managers set (data.pause) are kept. Field
// manager upgrade-night for the tick's keys; upgrade-night-ledger for data.retry_ledger only;
// upgrade-night-verify for data.verify and data.verify_table only (story 553).
function writeLaneState(manifest, manager = 'upgrade-night') {
  const m = manifest.metadata || {};
  // story 554: the one write outside upgrade-lane-state, the morning summary's delivery copy:
  // ConfigMap upgrade-orphan-report, field manager upgrade-night-summary, morning_* keys only
  const delivery = manager === SUMMARY_MANAGER && m.name === DELIVERY.name && m.namespace === DELIVERY.namespace
    && Object.keys(manifest.data || {}).length > 0 && Object.entries(manifest.data || {}).every(([k, v]) => DELIVERY_KEYS.includes(k) && typeof v === 'string');
  if (manifest.kind !== 'ConfigMap' || (!delivery && (m.name !== STATE.name || m.namespace !== STATE.namespace)) || Object.keys(manifest).some(k => !['apiVersion', 'kind', 'metadata', 'data'].includes(k))
    || !['upgrade-night', LEDGER_MANAGER, VERIFY_MANAGER, SUMMARY_MANAGER, ACTIVITY_MANAGER].includes(manager) || ((manager === LEDGER_MANAGER) !== (Object.keys(manifest.data || {}).join() === 'retry_ledger'))
    || ((manager === ACTIVITY_MANAGER) !== (Object.keys(manifest.data || {}).join() === 'activity')) || (manager === ACTIVITY_MANAGER && !m.resourceVersion)
    || ((manager === VERIFY_MANAGER) !== VERIFY_KEYS.includes(Object.keys(manifest.data || {}).sort().join())) || (manager !== VERIFY_MANAGER && Object.keys(manifest.data || {}).some(k => /^verify/.test(k)))
    || ((manager === SUMMARY_MANAGER) !== (delivery || Object.keys(manifest.data || {}).join() === 'morning'))) {
    throw new Error('writeLaneState: refused (only ConfigMap upgrade-agent/upgrade-lane-state may be written, and data.retry_ledger, data.verify and data.morning only by their own field managers; and the morning_* keys of upgrade-orphan-report by the summary\'s)');
  }
  const body = JSON.stringify(manifest);
  if (Buffer.byteLength(body) > MAX_STATE_BYTES) throw new Error(`state is ${Buffer.byteLength(body)} bytes, over the ${MAX_STATE_BYTES}-byte budget for one ConfigMap`);
  const r = spawnSync('kubectl', ['apply', '--server-side', `--field-manager=${manager}`, '--force-conflicts', '-o', 'json', '-f', '-'], { input: body, encoding: 'utf8', env: childEnv, maxBuffer: 64 * 1024 * 1024 });
  const what = `${m.namespace}/${m.name}${manager === LEDGER_MANAGER ? ' (data.retry_ledger)' : manager === VERIFY_MANAGER ? ' (data.verify)' : manager === SUMMARY_MANAGER ? (delivery ? ' (the morning summary\'s delivery copy)' : ' (data.morning)') : ''}`;
  if (r.status !== 0) { log(`ERROR upgrade-night: STATE WRITE FAILED for ${what} (kubectl exit ${r.status}): ${String(r.stderr).slice(0, 300)}`); return { ok: false, rv: null }; }
  let rv = null;
  try { rv = JSON.parse(r.stdout)?.metadata?.resourceVersion ?? null; } catch { rv = null; }
  log(`wrote ConfigMap ${what}`);
  return { ok: true, rv };
}

// story 554: the morning summary's delivery copy. ConfigMap upgrade-agent/upgrade-orphan-report
// is the report the health gate already reads (and may update: its Role is name-scoped get and
// update); it cannot read upgrade-lane-state. Server-side apply of the morning_* keys only,
// under field manager upgrade-night-summary (writeLaneState checks both): the shepherd's orphan
// keys (its client-side apply keeps keys it never set) and the gate's stamps are not touched.
const DELIVERY = { name: 'upgrade-orphan-report', namespace: 'upgrade-agent' };
const DELIVERY_KEYS = Object.freeze(['morning_text', 'morning_night', 'morning_composed_at', 'morning_ticks', 'morning_last_tick', 'morning_last_tick_expected', 'morning_mode']);
const deliveryManifest = data => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...DELIVERY }, data });

// A failed tick stays failed even if its best-effort error record lands. The failed
// Job is covered by UpgradeNightTickFailed, including a refused primary state write.
if (L.isMain(import.meta.url)) {
  tick().then(code => process.exit(code)).catch(e => {
    const at = new Date().toISOString();
    log(`upgrade-night: FAILED: ${e.message}`);
    const state = WRITE_STATE ? M.readNamedConfigMap(STATE.name, run) : null;
    let recorded = WRITE_STATE ? 'not written' : 'not written (local run)';
    if (state && M.pauseState(state.cm)) {
      recorded = 'failed';
      try { if (writeLaneState(stateManifest({ mode: MODE, updated: at, error: String(e.message).slice(0, 2000), summary: JSON.stringify({ mode: MODE, at, error: String(e.message).slice(0, 500), would_merge: null }) })).ok) recorded = 'error record only'; }
      catch (writeError) { log(`upgrade-night: error record failed: ${M.publicDetail(writeError.message)}`); }
    }
    logTickEvidence({ mode: MODE, at, error: `the tick failed: ${M.publicDetail(e.message)}` }, { state: recorded, exit: 1 });
    process.exit(1);
  });
}
