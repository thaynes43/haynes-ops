#!/usr/bin/env node
// night-summary.mjs — the morning summary of the night lane (story 554).
//
// Story: https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/554
// Design: OP512 comment 6193 ("A 06:30 New York digest at low priority says what merged, what
// was reverted and what waits for him"). Runbook: .agents/runbooks/upgrade-night-lane.md,
// "The morning summary (story 554)". Node 24 only, no dependencies.
//
// WHAT. Every tick composes from what the tick supplies: the open-PR records (the table),
// the dashboard's pre-PR names (two sections), the verifier's records (data.verify), the
// history document (upgrade-ledger, as the history phase left it), the history's own verdict
// and the claims step, plus work orders that held Lane A during the merge window. The text
// is in plain words, at most night.summary.max_bytes (1000, under
// Pushover's 1,024-character cap and page.sh's 1,000 clamp); when it does not fit, whole lines
// go from UPGRADED first and the last line says "+N more". The full lists stay in the facts.
//
// WHERE. run-night.mjs writes the record (text, facts, when it was composed and how many of
// the night's ticks completed) to upgrade-lane-state data.morning under the field manager
// upgrade-night-summary, and a delivery copy (morning_* keys only) to ConfigMap
// upgrade-orphan-report, the report the health gate already reads and may update (its Role is
// name-scoped get and update on that ConfigMap; it cannot read upgrade-lane-state). The gate's
// 06:30 New York CronJob (gate.sh morning-summary) reads the copy at that moment and sends it
// at Pushover priority -1; when the copy is missing or for an older night it sends its own
// "the lane wrote no summary" line, and it says when the lane did not finish the night.
//
// OUTSIDE TEXT. PR titles, package names, versions, check names and reasons come from GitHub
// and Renovate: clean() drops control and format characters, folds whitespace, redacts
// anything shaped like a GitHub token and caps the length. The text never reaches a shell
// command line: the sender passes it to curl as one quoted --form-string argument.

export const SUMMARY_SCHEMA = 'haynes.upgrade-morning/v1';
export const DELIVERY_KEYS = Object.freeze(['morning_text', 'morning_night', 'morning_composed_at', 'morning_ticks', 'morning_last_tick', 'morning_last_tick_expected', 'morning_mode']);
const parse = s => { try { return JSON.parse(s); } catch { return null; } };
const uniq = a => [...new Set(a)];
const iso = ms => new Date(ms).toISOString();

export function summaryConfig(rules) {
  const c = rules?.night?.summary || {};
  const int = (k, lo, hi) => Number.isInteger(c[k]) && c[k] >= lo && c[k] <= hi;
  const ok = int('max_bytes', 200, 1000) && /^([01]\d|2[0-3]):[0-5]\d$/.test(c.last_tick_local || '') && int('max_items_per_line', 1, 20) && int('max_name_chars', 8, 80) && int('max_reason_chars', 16, 200);
  return { ok, ...c, why: ok ? null : 'night.summary in upgrade-rules.json is invalid (max_bytes 200..1000, last_tick_local HH:MM, max_items_per_line 1..20, max_name_chars 8..80, max_reason_chars 16..200)' };
}

// ── outside text ────────────────────────────────────────────────────────────────────
const TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]+_eyJ[\w.-]*|(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,})\b)/g;
export function clean(s, cap) {
  let t = String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(TOKEN, '[redacted]');
  if (cap && [...t].length > cap) t = `${[...t].slice(0, Math.max(1, cap - 3)).join('').trimEnd()}...`;
  return t;
}
const bytes = s => Buffer.byteLength(s, 'utf8');

// Two sections of the Renovate dashboard hold updates without a pull request. Renovate writes
// no heading for an empty section (getBranchesListMd in its dependency-dashboard.ts, read at
// 45.57.0). So no heading means zero only when the rest is what Renovate writes: the inventory,
// which comes last, is there and closed, and every heading and checkbox is one of these.
const DASHBOARD_HEADINGS = new Set(['Config Migration Needed', 'Config Migration Needed (Blocked)', 'Repository Problems', 'Deprecations / Replacements',
  'Abandoned Dependencies', 'Pending Approval', 'Group Size Not Met', 'Awaiting Schedule', 'Rate-Limited', 'Errored', 'PR Creation Approval Required',
  'PR Edited (Blocked)', 'Pending Status Checks', 'Pending Branch Automerge', 'Other Branches', 'Open', 'PR Closed (Blocked)', 'Vulnerabilities']);
const DASHBOARD_BOX = /^- \[[ xX]\] <!-- (?:(?:approve|approveGroup|approvePr|other|rebase|recreate|retry|unlimit|unpend|unschedule)-branch=\S+|approve-all-pending-prs|create-all-(?:awaiting-schedule|rate-limited)-prs|create-config-migration-pr|rebase-all-open-prs) -->/;
const knownLayout = lines => lines.map(line => line.trim()).every(line => /^##?[ \t]/.test(line)
  ? DASHBOARD_HEADINGS.has(line.replace(/^##[ \t]+/, '')) : !/^[-*+] \[.?\]/.test(line) || DASHBOARD_BOX.test(line));

export const parsePendingApproval = body => parseSection(body, 'Pending Approval', 'approve', 'approve-all-pending-prs', 'The following branches are pending approval.');
export const parseAwaitingSchedule = body => parseSection(body, 'Awaiting Schedule', 'unschedule', 'create-all-awaiting-schedule-prs', 'The following updates are awaiting their schedule.');

// The names of the rows without a pull request, [] when the section is empty, null for
// unknown. The caller checks the issue's identity.
function parseSection(body, title, box, bulk, intro) {
  if (typeof body !== 'string' || body.length > 64 * 1024) return null;
  const lines = body.split(/\r?\n/);
  const inventory = lines.findIndex(line => line.trimEnd() === '## Detected Dependencies');
  if (inventory < 0) return null;
  const footer = lines.findIndex((line, i) => i > inventory && line.trimEnd() === '---');
  const dependencies = lines.slice(inventory + 1, footer < 0 ? undefined : footer).map(line => line.trim()).filter(Boolean);
  if (!['</details>', 'None detected'].includes(dependencies.at(-1))) return null;
  const containers = [];
  for (const line of dependencies) {
    if (line.startsWith('<details><summary>') && line.endsWith('</summary>')) containers.push('</details>');
    else if (line === '<blockquote>') containers.push('</blockquote>');
    else if (['</details>', '</blockquote>'].includes(line) && containers.pop() !== line) return null;
  }
  if (containers.length) return null;

  const heading = new RegExp(`^ {0,3}#{1,6}[ \\t]+${title.replace(' ', '[ \\t]+')}\\b`, 'i');
  const [start = -1, second] = lines.flatMap((line, i) => heading.test(line) ? [i] : []);
  const end = start < 0 ? 0 : lines.findIndex((line, i) => i > start && /^ {0,3}#{1,2}[ \t]+/.test(line));
  const mark = new RegExp(`<!--\\s*(?:${box}-branch|${bulk})\\b`);
  if (lines.some((line, i) => (i < start || i >= end) && mark.test(line))) return null; // its rows are somewhere else too
  if (start < 0) return knownLayout(lines.slice(0, inventory)) ? [] : null;
  if (second !== undefined || start >= inventory || lines[start].trimEnd() !== `## ${title}`) return null;
  const bulkRow = new RegExp(`^- \\[[ xX]\\] <!-- ${bulk} -->[ \\t]*.+$`);
  const branchRow = new RegExp(`^- \\[[ xX]\\] <!-- ${box}-branch=(renovate\\/[\\w./@+-]+) -->[ \\t]*([^<>]+)$`);
  const namesByBranch = new Map();
  // OP1631: Renovate puts its lookup warning between two rules after the last of these lists
  // (getDepWarningsDashboard). The section ends there, if nothing but the warning follows.
  const rows = lines.slice(start + 1, end).map(line => line.trim()).join('\n').replace(/\n---\n+> \[!WARNING\]\n> Renovate failed to look up .*(?:\n>.*)*\n+---\s*$/, '');
  for (const line of rows.split('\n')) {
    const row = line.trim();
    // Renovate can start the label immediately after the checkbox marker.
    if (!row || row.startsWith(intro) || /^### [^#]/.test(row) || bulkRow.test(row)) continue;
    const match = branchRow.exec(row);
    if (!match) return null;
    const [, branch, text] = match;
    if (/^\[.+\]\(\.\.\/pull\/\d+\)(?: \(.+\))?$/.test(text)) {
      namesByBranch.set(branch, null);
      continue;
    }
    const name = clean(text.replaceAll('`', ''))
      .replace(/^[a-z]+(?:\([^)]+\))?!?: /i, '')
      .replace(/^(?:update|pin) (?:(?:docker )?image |chart |dependency )?/i, '')
      .replace(/^\S+/, word => {
        // The namespace identifies an image such as goauthentik/server.
        const server = /(?:^|\/)([^/]+\/server(?:[:@][^/]*)?)$/.exec(word);
        return server?.[1] ?? shortName(word, 0);
      });
    if (!name) return null;
    // Membership is a dashboard observation. Both checkbox states describe the same row.
    if (!namesByBranch.has(branch)) namesByBranch.set(branch, name);
  }
  return namesByBranch.size ? [...namesByBranch.values()].filter(name => name !== null) : null;
}

// ── time in the lane's zone ──────────────────────────────────────────────────────────
export const nightOf = (ms, tz) => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); } catch { return iso(ms).slice(0, 10); } };
export const hhmm = (ms, tz) => { try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms)); } catch { return iso(ms).slice(11, 16); } };
const dayLabel = (ms, tz) => { try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'short' }).format(new Date(ms)); } catch { return iso(ms).slice(5, 10); } };

// The previous record (data.morning) or null; anything unreadable is null (a new night).
export function parseMorning(text) {
  const m = parse(text);
  return m && m.schema === SUMMARY_SCHEMA && typeof m.night === 'string' ? m : null;
}

// Shorten before capping: a long registry path must not eat the package's name. Keep the
// existing name in the facts too, for older readers; short_name is additive, not a schema change.
const shortName = (name, cap = 40) => clean(clean(name).split('/').filter(Boolean).at(-1), cap);
const nameFields = (name, cap) => ({ name: clean(name, cap), short_name: shortName(name, cap) });

// A blocked record's reason, in fewer words where its form is known: a check that failed again
// after the one retry names the check (story 549's "failed again on <sha> after one retry on
// <sha> at <time>: <checks>").
function shortReason(klass, reason) {
  const t = String(reason ?? '');
  if (klass === 'check-failing-after-retry') return t.replace(/^failed again on [0-9a-f]+ after one retry on [0-9a-f]+ at \S+: /, '');
  return t;
}

// ── the facts ───────────────────────────────────────────────────────────────────────
// in: { now, mode, rules, prev (parseMorning), records (open-PR lane records), verify (the
// verifier's records, data.verify items), doc (the history document or null), historyNote
// ({ needs_person, line } from the history phase), claims (summary.claims), and workOrders
// ({ inWindow, claimed } from the tick's work-order gate), pendingApproval and
// awaitingSchedule (names from this tick, or null for unknown; the message shows only the
// first), dashboardAt (when the Renovate issue last changed, or null), and pilotShadow (OP1544, dry-run only: { prs, error }
// from the tick's pilot shadow; undefined adds nothing), owed ([{ pr, state }]: the lane's
// own merges whose verdict or revert is still open), held ([{ item, pr, state, release }]: those that
// hold the lane until somebody settles them, run-night.mjs heldItems; release: OP1604) and pilotNight (OP556, only a live run on
// the pin's night: { pr, name, in_time, late, why }) and unifi (OP1606: the data of ConfigMap
// unifi-inventory, null when it is not there; undefined adds nothing) }.
export const SHADOW_FACTS_MAX = 40;
export function composeFacts({ now, mode, rules, prev = null, records = [], verify = null, doc = null, historyNote = null, claims = [], workOrders = null, pendingApproval, awaitingSchedule, dashboardAt, pilotShadow, owed = null, held = null, pilotNight, unifi }) {
  const cfg = summaryConfig(rules);
  const tz = rules?.night?.timezone || 'America/New_York';
  const night = nightOf(now, tz);
  const same = prev?.night === night;
  // the window: from where the last night's record ended, so nothing merged by day is lost
  const from = same ? prev.window_from : prev?.composed_at && Date.parse(prev.composed_at) < now ? prev.composed_at : iso(now - 24 * 3600e3);
  const inWindow = at => { const t = Date.parse(at); return Number.isFinite(t) && t > Date.parse(from) && t <= now; };
  const N = cfg.max_name_chars || 40, R = cfg.max_reason_chars || 90;
  const facts = { night, window_from: from, mode, merged: [], verified: [], checking: [], failed: [], reverted: [], waits: { needs_person: [], awaiting_pin: [], blocked: [], owner: [], history: null }, claims: [], unreadable: [] };
  const listed = names => ({ count: names?.length ?? null, names: (names ?? []).map(name => clean(name, N)) });
  if (pendingApproval !== undefined) facts.renovate_pending_approval = listed(pendingApproval);
  if (awaitingSchedule !== undefined) facts.renovate_awaiting_schedule = listed(awaitingSchedule);
  if (unifi !== undefined) facts.unifi = unifiFacts(unifi);
  if (dashboardAt !== undefined) facts.renovate_issue_updated_at = Number.isFinite(Date.parse(dashboardAt)) ? iso(Date.parse(dashboardAt)) : null;

  const itemOf = pr => Object.values(doc?.items || {}).find(i => i?.pr === pr) || {};

  // merged and reverted: the history's events in the window
  if (!doc || !Array.isArray(doc.events)) facts.unreadable.push('the history (upgrade-ledger): what merged and what was reverted are not known');
  else {
    for (const ev of doc.events) {
      if (!inWindow(ev.at)) continue;
      const d = doc.items?.[ev.item_id] || {};
      const base = { pr: ev.carrier?.pr ?? null, ...nameFields(d.name, N), to: clean(d.to, 24), at: ev.at };
      if (ev.type === 'merged') facts.merged.push({ ...base, by: ev.actor?.kind || 'unknown', by_login: clean(ev.actor?.login || '', 40) || null });
      else if (['revert-merged', 'recovery-verified', 'recovery-failed'].includes(ev.type)) {
        // one entry per item: the revert, then whether the target recovered (the last word wins)
        let x = facts.reverted.find(r => r.item === ev.item_id);
        if (!x) facts.reverted.push(x = { ...base, item: ev.item_id, recovered: null, reason: null });
        if (ev.type === 'revert-merged') x.reverted_at = ev.at;
        if (ev.type === 'recovery-verified') x.recovered = true;
        if (ev.type === 'recovery-failed') { x.recovered = false; x.reason = clean(ev.reason, R); if (ev.class === NOT_PROVED) x.not_proved = true; }
        x.at = ev.at;
      }
    }
    // OP556, OP1600: a merge of the lane that a person must settle holds the lane's next merge, so
    // it is said every morning until then, with what the history last said about it
    const stuck = (held || []).map(x => {
      const d = doc.items?.[x.item] || {}, ev = doc.events.findLast(e => e.item_id === x.item && ['escalated', 'recovery-failed'].includes(e.type));
      return { pr: x.pr, ...nameFields(d.name, N), to: clean(d.to, 24), at: ev?.at ?? null, class: ev?.type === 'recovery-failed' && ev.class !== NOT_PROVED ? ev.type : ev?.class || null, drill: ev?.drill === true, state: x.state, ...(x.release && { release: x.release }) };
    });
    // and one it has not taken back when this run ends; after the last run that is the morning
    for (const x of (owed || []).filter(o => ['failed', 'reverting'].includes(o.state))) {
      const d = itemOf(x.pr);
      stuck.push({ pr: x.pr, ...nameFields(d.name, N), to: clean(d.to, 24), class: x.state, drill: false });
    }
    if (stuck.length) facts.waits.given_up = stuck;
  }
  // the verifier's records: verified in the window; open; failed; and the marks for a person
  if (!verify) facts.unreadable.push('the verifier\'s records (data.verify)');
  for (const r of Object.values(verify || {})) {
    const base = { pr: r.pr, ...nameFields(r.name, N), practice: !!r.practice };
    if (r.verdict === 'verified' && inWindow(r.verdict_at)) facts.verified.push(base);
    else if (r.verdict === 'failed' && (inWindow(r.verdict_at) || !r.final)) facts.failed.push({ ...base, attribution: r.attribution || null, why: clean((r.failing || []).map(f => `${f.fact} ${f.class}`).join(', '), R) });
    // OP1600: a later merge put another version in its place: said on its upgrade line, no failure
    else if (r.verdict === 'replaced' && inWindow(r.verdict_at)) (facts.replaced ??= []).push({ ...base, by: clean(uniq((r.replaced_by || []).map(x => x.to)).join(', '), 24), by_pr: r.replaced_by?.[0]?.pr ?? null });
    else if (!r.final) facts.checking.push({ ...base, verdict: r.verdict, ...(r.others_down && !r.needs_person && { others_down: r.others_down }), why: clean((r.waiting_for || [])[0] || (r.unreadable || []).join(', ') || r.why, R) });
    const finalPractice = r.practice === true && r.final === true;
    if ((r.needs_person || r.unchecked) && (!finalPractice || r.verdict_at == null || inWindow(r.verdict_at))) {
      facts.waits.needs_person.push({ ...base, ...(r.others_down && { others_down: r.others_down }), nights: (r.nights || []).length, given_up: !!r.gave_up, ...(r.known && { known: r.known }), ...(r.unchecked && { unchecked: true }), why: clean(String(r.why || '').replace(/^(?:NEEDS A PERSON|COULD NOT BE CHECKED): [^;]*; /, ''), R) });
    }
    if (String(r.pin?.state || '').startsWith('awaiting') && !r.final) facts.waits.awaiting_pin.push({ ...base, why: clean(String((r.facts || []).find(f => f.fact === 'pin')?.detail || r.pin.state).replace(/^awaiting the digest pin of [^:]+: /, ''), R) });
  }
  // the open PRs: blocked with the reason; the owner's lane
  for (const r of records || []) {
    if (r.lane === 'BLOCKED') facts.waits.blocked.push({ pr: r.pr, ...nameFields(r.package || r.title, N), class: clean(r.class, 40), why: clean(shortReason(r.class, r.reason), R) });
    else if (r.lane === 'LANE-B-OWNER') facts.waits.owner.push({ pr: r.pr, ...nameFields(r.package || r.title, N), class: clean(r.class, 40) });
  }
  if (historyNote?.needs_person) facts.waits.history = clean(historyNote.line, R * 2);
  facts.claims = (claims || []).map(c => ({ pr: c.pr, outcome: c.outcome, holder: c.holder ?? null, lane_state: c.lane_state ?? null, sig: c.sig, practice: c.practice }));

  // The delivery tick is outside the merge window. Carry the last observed hold and
  // its coverage through later ticks, even if the work order closes before morning.
  const priorOrders = same ? prev.facts?.work_orders : null;
  const orders = { in_window_runs: 0, held_runs: 0, last_hold: null, ...priorOrders };
  if (workOrders?.inWindow) {
    orders.in_window_runs++;
    const candidates = (records || []).filter(r => r.lane === 'LANE-A').length;
    if (candidates && workOrders.claimed.length) {
      orders.held_runs++;
      orders.last_hold = { at: iso(now), candidates, ids: [...workOrders.claimed].sort() };
    }
  }
  facts.work_orders = orders;

  // OP556: on the pin's night, whether the pilot merged, and if not the last reason a run gave
  // in the pilot's time. A run outside it, a run that only came too late, and a run after the
  // night's one slot was used say nothing new, so the reason before them stays.
  if (pilotNight) {
    const prior = same && prev.facts?.pilot_night?.pr === pilotNight.pr ? prev.facts.pilot_night : null, slot = doc?.meta?.pilot;
    const used = slot?.pr === pilotNight.pr && nightOf(Date.parse(slot.at), tz) === night ? slot.at : null;
    const fresh = pilotNight.in_time && pilotNight.why && !(prior?.why && (pilotNight.late || (used && prior.slot === used)));
    facts.pilot_night = { pr: pilotNight.pr, ...nameFields(pilotNight.name || prior?.name || itemOf(pilotNight.pr).name, N),
      ...(fresh ? { why: clean(pilotNight.why, R * 2), at: iso(now), slot: used } : { why: prior?.why ?? null, at: prior?.at ?? null, slot: prior?.slot ?? null }),
      outcome: !Array.isArray(doc?.events) ? 'unreadable' : (used && slot.state === 'merged') || doc.events.some(ev => ev.type === 'merged' && ev.carrier?.pr === pilotNight.pr) ? 'merged'
        : used && slot.state === 'reserved' ? 'unknown' : 'not-merged' };
  }

  // OP1544: the night's pilot shadow, facts only (the text does not change). Each lane-A PR's
  // last answer, and, carried through the night's ticks, when and at which head it last
  // qualified. A tick that did not get to a PR ("not checked: ...", the PRs take turns) leaves
  // the last real answer for the same head. At most SHADOW_FACTS_MAX entries, newest answer first.
  if (pilotShadow !== undefined) {
    const valid = x => x && Number.isSafeInteger(x.pr) && x.pr > 0;
    const prior = same && Array.isArray(prev.facts?.pilot_shadow) ? prev.facts.pilot_shadow.filter(valid) : [];
    const byPr = new Map(prior.map(x => [x.pr, x]));
    for (const x of (Array.isArray(pilotShadow?.prs) ? pilotShadow.prs : []).filter(valid)) {
      const old = byPr.get(x.pr), head = /^[0-9a-f]{40}$/.test(x.head || '') ? x.head : null, yes = x.qualifies === true;
      const ticks = (Number.isSafeInteger(old?.ticks) ? old.ticks : 0) + 1, unchecked = v => /^not checked: /.test(v.first_blocker || '');
      if (old && old.head === head && unchecked(x) && !unchecked(old)) { byPr.set(x.pr, { ...old, ticks }); continue; }
      byPr.set(x.pr, { pr: x.pr, head, qualifies: yes, first_blocker: yes ? null : clean(x.first_blocker, R * 2), at: iso(now),
        qualified_at: yes ? iso(now) : old?.qualified_at ?? null, qualified_head: yes ? head : old?.qualified_head ?? null, ticks });
    }
    facts.pilot_shadow = [...byPr.values()].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0) || a.pr - b.pr).slice(0, SHADOW_FACTS_MAX);
    if (pilotShadow?.error || !Array.isArray(pilotShadow?.prs)) facts.pilot_shadow_error = clean(pilotShadow?.error || 'the pilot shadow gave no answer this tick', R * 2);
  }
  return facts;
}

// OP1606: the device updates that the nightly UniFi job lists (scripts/upgrade-agent/unifi-runner.md).
// The list and the job's last run have a time each: a new list can stand beside an old run.
const time = s => { const t = Date.parse(s); return Number.isFinite(t) ? iso(t) : null; };
function unifiFacts(data) {
  const devices = parse(data?.['inventory.json']), run = parse(data?.['last-run.json']), observed_at = time(data?.observed_at);
  if (!Array.isArray(devices) || !devices.length || !observed_at) return { updates: null };
  const open = devices.filter(d => d?.firmwareUpdatable === true);
  return { updates: open.length, oldest_since: open.map(d => time(d.firstSeen)).filter(Boolean).sort()[0] ?? null, offline: devices.filter(d => d?.online === false).length,
    observed_at, last_run_at: time(run?.at), outcome: clean(run?.outcome, 20) || null, live: typeof run?.live === 'boolean' ? run.live : null };
}

// One line, only when an update has waited 7 days or the list is older than 2 days. "Practice
// mode" stands in it, because a job that installs nothing must not read like "nothing to do".
export function unifiLine(u, now) {
  if (!u) return null;
  if (u.updates === null) return 'UniFi: the list of device updates cannot be read';
  const days = at => Math.floor((now - Date.parse(at)) / 86400e3), waits = u.oldest_since ? days(u.oldest_since) : 0;
  const stale = at => at && now - Date.parse(at) > 2 * 86400e3, old = stale(u.observed_at);
  if (waits < 7 && !old) return null;
  const mode = u.live === true ? '' : u.live === false ? ' (practice mode)' : ' (mode unknown)';
  return `UniFi: ${u.updates} update${u.updates === 1 ? ' waits' : 's wait'}${u.updates ? `, oldest ${waits} day${waits === 1 ? '' : 's'}` : ''}${mode}${old ? `; list is ${days(u.observed_at)} days old` : stale(u.last_run_at) ? `; last run ${days(u.last_run_at)} days ago` : ''}`;
}

// ── the text ────────────────────────────────────────────────────────────────────────
// Fixed reasons in display precedence. A failed check, explicit hold or incomplete
// evidence takes precedence over an owner gate on the same open PR.
const PR_WAITS = [
  ['check-failing-after-retry', 'ci', 'failed after retry'],
  ['check-failing', 'ci', 'check failing'],
  ['hold', 'held', 'standing hold'],
  ['vet-hold', 'held', 'held by review'],
  ['facts-incomplete', 'waiting', 'facts unreadable'],
  ['checks-incomplete', 'waiting', 'checks pending'],
  ['v1-restart', 'action', 'v1 restart window'],
  ['major', 'action', 'major'],
  ['prerelease', 'action', 'prerelease'],
  ['rule-owner', 'action', 'owner decision'],
];

function prWaitClasses(record) {
  const classes = new Set([record?.class]);
  // A saved wait has only its primary class. Current lane records also carry the secondary
  // findings, such as a failed check under a major gate or a standing hold under a major.
  for (const finding of Array.isArray(record?.findings) ? record.findings : []) {
    const match = /^(?:BLOCKED|LANE-B-OWNER)\/([a-z0-9-]+):/.exec(finding);
    if (match) classes.add(match[1]);
  }
  const hasChecks = checks => Array.isArray(checks) && checks.length > 0;
  if (hasChecks(record?.checks?.failing)) classes.add('check-failing');
  if (hasChecks(record?.checks?.pending) || hasChecks(record?.checks?.missing)) classes.add('checks-incomplete');
  return classes;
}

function prWait(classes, owner) {
  const matches = PR_WAITS.filter(([cls]) => classes.has(cls) && (cls !== 'check-failing' || !classes.has('check-failing-after-retry')));
  if (!matches.length) return owner ? ['action', 'owner decision'] : ['waiting', 'blocked'];
  return [matches[0][1], ...matches.map(([, , words]) => words)];
}

// Why the lane did not take a failed merge back: the class of the history's escalated event, or
// the state in which the night ended.
const NOT_REVERTED = {
  failed: ' yet', reverting: ' yet',
  'cannot-tell-which-change': ': cause unclear',
  'revert-time-box': ': the lane ran out of time',
  'revert-pr-closed': ': its revert PR was closed',
  'revert-write-denied': ': GitHub refused the revert',
};
// It was taken back, and the target is not well, or was never read as well.
const NOT_PROVED = 'recovery-not-proved';
// OP1600: or a later merge replaced it before it was verified: nothing failed.
const TAKEN_BACK = { 'recovery-failed': 'taken back, but still not healthy', [NOT_PROVED]: 'taken back, recovery not confirmed', replaced: 'replaced by a later merge' };
// OP1600: each of them holds the lane's next merge (upgrade-history.mjs pilotHistoryRefusal). Only a
// `resolved` event to `done` releases an escalated one (OP1604: from a reviewed file in git). The
// runbook ("What releases the lane") has the way out of each other state.
const RELEASE_WORDS = { refused: 'release refused', waits: 'release waits' };
const holdWords = x => (!x.state ? [] : x.state === 'escalated' ? ['lane held', RELEASE_WORDS[x.release] ?? 'needs release file'] : [`${x.state.replaceAll('_', ' ')}, lane still held`, 'see runbook']);

// OP1605: the update is not charged, because other apps failed at the same time. It may have broken them.
const heldWords = x => (x.others_down ? [`held: ${x.others_down} other apps were down too`] : []);

function waitGroups(waits, records, cfg) {
  const byPr = new Map((records ?? []).map(x => [String(x.pr), x]));
  const waiting = new Map();
  const itemFor = x => {
    const key = String(x.pr);
    if (!waiting.has(key)) waiting.set(key, { ...x, section: null, reasons: new Set(), classes: prWaitClasses(byPr.get(key)) });
    return waiting.get(key);
  };
  const add = (item, section, ...reasons) => {
    item.section ??= section;
    for (const reason of reasons) item.reasons.add(reason);
  };
  const addPrWait = (x, owner) => {
    const item = itemFor(x);
    item.classes.add(x.class);
    add(item, ...prWait(item.classes, owner));
  };
  // A failed merge that the lane left for a person comes first (OP556).
  for (const x of waits.given_up ?? []) {
    add(itemFor(x), 'action', TAKEN_BACK[x.class] ?? (x.class ? `${x.drill ? 'revert drill' : 'failed'}, NOT taken back${NOT_REVERTED[x.class] ?? ''}` : 'not settled'), ...holdWords(x));
  }
  // An explicit verifier escalation stays actionable even if the same PR is also waiting.
  for (const x of waits.needs_person ?? []) {
    // OP1631: only the proof was missing, so nobody is asked
    if (x.unchecked) { add(itemFor(x), 'unchecked', `open ${x.nights} night${x.nights === 1 ? '' : 's'}`); continue; }
    add(itemFor(x), 'action', ...failureWords(x.known), ...heldWords(x), Number.isInteger(x.nights) ? `open ${x.nights} night${x.nights === 1 ? '' : 's'}` : 'needs review', ...(x.given_up ? ['checks abandoned'] : []));
  }
  for (const x of waits.awaiting_pin ?? []) add(itemFor(x), null, 'pin pending');
  for (const x of waits.blocked ?? []) addPrWait(x, false);
  for (const x of waits.owner ?? []) addPrWait(x, true);
  const groups = { action: [], ci: [], held: [], waiting: [], unchecked: [], checkFailures: 0, holds: 0, unreadablePrs: [] };
  for (const x of waiting.values()) {
    groups[x.section ?? 'waiting'].push(`- ${prName(x, cfg)}: ${[...x.reasons].join('; ')}`);
    if (x.classes.has('check-failing') || x.classes.has('check-failing-after-retry')) groups.checkFailures++;
    if (x.classes.has('hold') || x.classes.has('vet-hold')) groups.holds++;
    if (x.classes.has('facts-incomplete')) groups.unreadablePrs.push(x.pr);
  }
  if (waits.history) groups.action.push('- history: needs review');
  return groups;
}

const FAILURE_WORDS = [
  [/job-failed/, 'job failed'], [/crash-loop/, 'pods crashing'],
  [/not-applied/, 'rollout failed'], [/critical-alert/, 'critical alert'],
  [/wrong-image/, 'wrong image'], [/churn/, 'pods replaced'],
  [/restart-growth/, 'restarts growing'], [/not-ready/, 'not ready'],
  [/image-pull/, 'image pull failed'], [/pin-timeout/, 'pin timed out'], [/build failed/, 'build failed'],
];
const failureWords = why => FAILURE_WORDS.filter(([re]) => re.test(why || '')).map(([, words]) => words);
const displayName = (x, cfg) => shortName(x.short_name || x.name, cfg.max_name_chars || 40) || 'unknown';
const prName = (x, cfg) => `#${clean(x.pr, 12)} ${displayName(x, cfg)}`;

// Reverting is said only when the claim's own state says a revert is under way (story 753).
export function claimWords(c) {
  if (!c) return '';
  if (c.outcome === 'claimed') return c.lane_state === 'reverting' ? 'lane reverting' : 'lane owns fix';
  if (c.outcome === 'triage-holds' || (c.outcome === 'lost' && c.holder === 'triage')) return 'triage owns fix';
  if (c.outcome === 'lane-holds') return 'lane fixing another update';
  if (c.outcome === 'budget-exhausted') return 'fix budget spent; no revert this run';
  if (c.outcome === 'unreadable') return 'owner unreadable';
  return 'fix unclaimed';
}

// The UniFi line stands above UPGRADED and below all the rest. If it does not fit there, the
// message is the one without it, so it never takes the place of a line that needs a person.
export function composeText(facts, context) {
  const line = unifiLine(facts.unifi, context.now);
  const added = line && composeLines(facts, context, line);
  return added && added.text.split('\n').includes(line) ? added : composeLines(facts, context);
}

function composeLines(facts, { now, cfg, tz, finished, records }, unifi) {
  const historyKnown = !facts.unreadable.some(u => u.startsWith('the history'));
  const checksKnown = !facts.unreadable.some(u => u.startsWith('the verifier'));
  const waits = waitGroups(facts.waits ?? {}, records, cfg);

  // One line per package, at its most recently merged version. Keep the first appearance's
  // position for a stable list. Compare timestamps, not input order or semver (also digests).
  const packageKey = x => `${x.name}\0${displayName(x, cfg)}`;
  const upgrades = new Map();
  for (const x of facts.merged) {
    const key = packageKey(x);
    const old = upgrades.get(key);
    if (!old || Date.parse(x.at) >= Date.parse(old.at)) upgrades.set(key, x);
  }
  const counts = [
    `${historyKnown ? upgrades.size : '?'} in`,
    `${historyKnown ? facts.reverted.length : '?'} reverted`,
    `${checksKnown ? facts.failed.length : '?'} failed verification`,
    `${waits.action.length} need you`,
    `${waits.checkFailures} PR check failures`,
    `${waits.holds} held`,
    `${waits.waiting.length} waiting`,
  ];
  if (waits.unchecked.length) counts.push(`${waits.unchecked.length} could not be checked`);
  if (checksKnown && facts.checking.length) counts.push(`${facts.checking.length} still being checked`);
  const pending = facts.renovate_pending_approval;
  const modeLabel = facts.mode === 'live' ? '' : ' (dry-run)';
  const lines = [`Updates ${dayLabel(now, tz)}${modeLabel}: ${counts.join(', ')}`];
  const troubleRow = lines.length;
  const trouble = [];
  const unreadableFacts = facts.unreadable.map(u => u.startsWith('the history') ? 'history' : u.startsWith('the verifier') ? 'checks' : clean(u, cfg.max_reason_chars || 90));
  if (waits.unreadablePrs.length === 1) unreadableFacts.push(`PR #${clean(waits.unreadablePrs[0], 12)}`);
  else if (waits.unreadablePrs.length > 1) unreadableFacts.push('PR facts');
  const unreadableOwners = facts.claims.filter(c => c.outcome === 'unreadable');
  if (!finished) trouble.push('NIGHT INCOMPLETE');
  if (unreadableFacts.length) trouble.push(`UNREADABLE: ${unreadableFacts.join('; ')}`);
  for (const c of unreadableOwners) trouble.push(`UNREADABLE: owner #${clean(c.pr, 12)}`);
  if (trouble.length) lines.push(trouble.join('; '));
  // The byte fitter can drop the hold before it drops the incomplete-night warning.
  const orders = facts.work_orders;
  if (orders?.last_hold) {
    const { candidates, ids } = orders.last_hold;
    const order = `${clean(ids[0], 32)}${ids.length > 1 ? ` +${ids.length - 1}` : ''}`;
    lines.push(`Work order hold in ${orders.held_runs}/${orders.in_window_runs} merge-window runs (last: ${order}, ${candidates} Lane A PR${candidates === 1 ? '' : 's'})`);
  }
  // On its night, a pilot that did not merge gets one line; one that did is under UPGRADED.
  const pilot = facts.pilot_night;
  if (pilot && pilot.outcome !== 'merged') lines.push(`Pilot ${prName(pilot, cfg)}: ${pilot.outcome === 'unreadable' ? 'not known whether it merged' : pilot.outcome === 'unknown' ? 'the answer to its merge call is not known yet'
    : `not merged; ${pilot.why ? clean(pilot.why, cfg.max_reason_chars || 90) : 'no run checked it in its time'}`}`);
  const group = (heading, items) => { if (items.length) lines.push(heading, ...items); };
  group('NEED YOU:', waits.action);
  const firstFailureRow = lines.length + 1;
  const failures = !checksKnown ? [] : facts.failed.map(x => {
    const reasons = failureWords(x.why);
    if (!reasons.length) reasons.push('checks failed');
    reasons.push(x.attribution === 'own-regression' ? 'by update' : 'cause unclear');
    const who = claimWords(facts.claims.find(k => k.pr === x.pr));
    return `- ${prName(x, cfg)}: ${reasons.join(', ')}${who ? `; ${who}` : ''}`;
  });
  group('FAILED:', failures);
  const firstRevertRow = lines.length + 1;
  group('REVERTED:', facts.reverted.map(x => {
    const reasons = x.recovered === true ? ['recovered'] : x.recovered === false ? [x.not_proved ? 'recovery not confirmed' : 'not recovered', ...failureWords(x.reason)] : ['recovery unchecked'];
    return `- ${prName(x, cfg)}${x.to ? ` ${clean(x.to, 24)}` : ''}: ${reasons.join('; ')}`;
  }));
  const held = checksKnown ? facts.checking.filter(x => x.others_down).map(x => `- ${prName(x, cfg)}: ${heldWords(x)}`) : [];
  group('CHECKING:', [...held.slice(0, 5), ...(held.length > 5 ? [`- ${held.length - 5} more held`] : [])]); // the groups below need room
  group('PR CHECKS:', waits.ci);
  group('HELD:', waits.held);
  group('WAITING:', waits.waiting);
  group('COULD NOT BE CHECKED:', waits.unchecked);
  if (unifi) lines.push(unifi);
  // This is activity during the span, not a live inventory: explicitly mark a rolled-back
  // target. Recovery timestamps must not make a later re-merge look reverted. Older facts
  // have only at, which is the best timestamp available for their revert.
  const wasReverted = x => facts.reverted.some(r => packageKey(r) === packageKey(x) && (!r.to || r.to === x.to) && Date.parse(r.reverted_at || r.at) >= Date.parse(x.at));
  const replacedBy = x => (facts.replaced || []).find(r => r.pr === x.pr)?.by;
  group('UPGRADED:', [...upgrades.values()].map(x => `- ${displayName(x, cfg)}${x.to ? ` ${clean(x.to, 24)}` : ''}${wasReverted(x) ? ': reverted' : replacedBy(x) ? `: replaced by ${replacedBy(x)}` : ''}`));
  const maxBytes = cfg.max_bytes || 1000;
  const fitWithCoverage = rows => {
    const fitted = fit(rows, maxBytes);
    const kept = rows.length - fitted.cut;
    const lostCoverage = kept <= troubleRow;
    const lostAllFailures = failures.length > 0 && kept <= firstFailureRow;
    if (!trouble.length || (!lostCoverage && !lostAllFailures)) return fitted;
    // Keep compact coverage only if it restores the warning or at least one failure row.
    const flags = [];
    if (!finished) flags.push('NIGHT INCOMPLETE');
    if (unreadableFacts.length || unreadableOwners.length) flags.push('UNREADABLE FACTS');
    const compactRows = rows.with(troubleRow, flags.join('; '));
    const compact = fit(compactRows, maxBytes);
    const compactKept = rows.length - compact.cut;
    const recoveredCoverage = lostCoverage && compactKept > troubleRow;
    const recoveredFailure = lostAllFailures && compactKept > firstFailureRow;
    return recoveredCoverage || recoveredFailure ? compact : fitted;
  };

  const baseline = fitWithCoverage(lines);
  if (!pending) return baseline;
  // Coverage and the first failure and revert rows take precedence over dashboard text.
  const kept = lines.length - baseline.cut;
  const required = Math.max(0,
    trouble.length && troubleRow < kept ? troubleRow : 0,
    failures.length && firstFailureRow < kept ? firstFailureRow : 0,
    facts.reverted.length && firstRevertRow < kept ? firstRevertRow : 0);
  const status = pending.count === null ? 'pre-PR queue unknown' : `${pending.count} pre-PR pending`;
  const headline = `${lines[0]}, ${status}`;
  const fitted = fitWithCoverage(lines.with(0, headline));
  if (!fitted.text.startsWith(headline) || required >= lines.length - fitted.cut) return baseline;

  // A short preview on the counts line survives cuts to long PR lists.
  const names = pending.names.slice(0, Math.min(cfg.max_items_per_line, 2))
    .map(name => bytes(name) <= 46 ? name : clean(name, 13));
  for (let n = names.length; n > 0; n--) {
    const preview = `${headline} (${names.slice(0, n).join(', ')})`;
    const detail = fitWithCoverage(lines.with(0, preview));
    if (detail.text.startsWith(preview) && required < lines.length - detail.cut) return detail;
  }
  return fitted;
}

// Cut whole lines from the bottom: UPGRADED first, then punch-list entries only if necessary.
// +N more counts omitted entries, not headings; lines_cut still counts all omitted lines.
export function fit(lines, maxBytes) {
  const all = lines.map(l => String(l));
  const join = a => a.join('\n');
  const heading = l => /^(NEED YOU|FAILED|REVERTED|UPGRADED):?$/.test(l) || (/:$/.test(l) && !l.startsWith('- '));
  const more = keep => `+${all.slice(keep).filter(l => !heading(l)).length} more`;
  if (bytes(join(all)) <= maxBytes) return { text: join(all), cut: 0 };
  for (let keep = all.length - 1; keep >= 1; keep--) {
    if (heading(all[keep - 1])) continue;
    const text = join([...all.slice(0, keep), more(keep)]);
    if (bytes(text) <= maxBytes) return { text, cut: all.length - keep };
  }
  // Defensive fallback for callers of fit with an oversized first line: UTF-8 stays whole.
  let first = all[0];
  while (first && bytes(`${first}\n${more(1)}`) > maxBytes) first = [...first].slice(0, -1).join('');
  return { text: `${first}\n${more(1)}`, cut: all.length - 1 };
}

// ── the record, and the delivery copy ───────────────────────────────────────────────
export function composeMorning({ now, mode, rules, prevText = null, records, verify, doc, historyNote, claims, workOrders, pendingApproval, awaitingSchedule, dashboardAt, pilotShadow, owed, held, pilotNight, unifi }) {
  const cfg = summaryConfig(rules);
  if (!cfg.ok) return { ok: false, why: cfg.why };
  const tz = rules.night.timezone;
  const prev = parseMorning(prevText);
  const facts = composeFacts({ now, mode, rules, prev, records, verify, doc, historyNote, claims, workOrders, pendingApproval, awaitingSchedule, dashboardAt, pilotShadow, owed, held, pilotNight, unifi });
  const ticks = prev?.night === facts.night && Number.isInteger(prev.ticks_completed) ? prev.ticks_completed + 1 : 1;
  // finished: this tick is the night's last one (review L6). The count is information only: the
  // night the clocks go forward has 16 ticks, the night they go back may have more than 20.
  const last = hhmm(now, tz);
  const finished = last >= cfg.last_tick_local;
  const { text, cut } = composeText(facts, { now, cfg, tz, finished, records });
  const morning = { schema: SUMMARY_SCHEMA, night: facts.night, composed_at: iso(now), window_from: facts.window_from, ticks_completed: ticks, finished,
    last_tick_local: last, expected_last_tick_local: cfg.last_tick_local, mode, bytes: bytes(text), lines_cut: cut, text, facts };
  const delivery = { morning_text: text, morning_night: facts.night, morning_composed_at: morning.composed_at, morning_ticks: String(ticks), morning_last_tick: last, morning_last_tick_expected: cfg.last_tick_local, morning_mode: mode };
  return { ok: true, morning, delivery };
}
