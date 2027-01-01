#!/usr/bin/env node
// Offline morning-template tests (stories 554, 890, 1230). Runner fixtures use fake gh and
// kubectl. No network or delivery. --sample prints the stored records and five-PR regression.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const RES = join(ROOT, 'kubernetes/main/apps/upgrade-agent/shepherd/app/resources');
const L = await import(join(RES, 'lane-classify.mjs'));
const S = await import(join(RES, 'night-summary.mjs'));
const V = await import(join(RES, 'night-verify.mjs'));
const rules = JSON.parse(readFileSync(join(RES, 'upgrade-rules.json'), 'utf8'));
const vfx = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/verify-20261113.json'), 'utf8'));
const mfx = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/morning-20261113.json'), 'utf8'));
const real18 = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/morning-20261118.json'), 'utf8'));
const waits19 = JSON.parse(readFileSync(join(ROOT, 'scripts/upgrade-agent/fixtures/morning-pr-waits-20261119.json'), 'utf8'));
const REPO = 'thaynes43/haynes-ops';
const bytes = s => Buffer.byteLength(s, 'utf8');
const at = s => Date.parse(s);
const lines = t => t.split('\n');
const SAMPLE = process.argv.includes('--sample');
let passes = 0, fails = 0;
const ok = (cond, name, detail = '') => { if (cond) { passes++; console.log(`ok    ${name}`); } else { fails++; console.log(`FAIL  ${name}${detail ? `: ${detail}` : ''}`); } };
const section = s => console.log(`\n== ${s}`);
const LAST = at('2026-11-13T10:45:05.419Z');
const PREV = { schema: S.SUMMARY_SCHEMA, night: '2026-11-12', composed_at: '2026-11-12T10:45:00.000Z', window_from: '2026-11-11T10:45:00.000Z', ticks_completed: 19 };
const SAME = { ...PREV, night: '2026-11-13', composed_at: '2026-11-13T10:30:05.000Z', window_from: PREV.composed_at };
const doc13 = V.docOf(vfx.prs, { repo: REPO, rules, at: '2026-11-13T12:00:00Z' });
const vrec = (pr, name, extra = {}) => ({ pr, name, practice: true, verdict: 'verified', verdict_at: '2026-11-13T10:30:00.000Z', final: true, ...extra });
const verified13 = Object.fromEntries([[4869, 'ghcr.io/seerr-team/seerr'], [4870, 'rhasspy/wyoming-piper'], [4871, 'anthropics/claude-code-action'], [4873, 'ghcr.io/traefik/helm/traefik'], [4874, 'mirror.gcr.io/cloudflare/cloudflared']].map(([pr, n]) => [`i${pr}`, vrec(pr, n)]));
const compose = (o = {}) => S.composeMorning({ now: LAST, mode: 'dryrun', rules, prevText: JSON.stringify(SAME), records: [], verify: {}, doc: { events: [], items: {} }, historyNote: { needs_person: false, line: 'ok' }, claims: [], ...o });
const ev = (type, atS, item, pr, extra = {}) => ({ type, at: atS, item_id: item, carrier: { pr }, ...extra });
const render = (facts, cfg = rules.night.summary) => S.composeText(facts, { now: at(real18.composed_at), cfg, tz: rules.night.timezone, ticks: real18.ticks_completed, finished: real18.finished });
const first = m => lines(m.morning.text)[0];
const quietCounts = '0 in, 0 reverted, 0 failed verification, 0 need you, 0 PR check failures, 0 held, 0 waiting';

section('0. configuration');
{
  const c = S.summaryConfig(rules);
  ok(c.ok && c.max_bytes === 1000 && c.last_tick_local === '05:45' && c.ticks_per_night === undefined, '1000-byte limit, last tick 05:45, no fixed tick count');
  ok(!S.summaryConfig({ night: { summary: { ...rules.night.summary, max_bytes: 1100 } } }).ok, 'limit above the sender clamp refused');
  ok(!S.summaryConfig({ night: { summary: { ...rules.night.summary, max_bytes: 199 } } }).ok, 'limit below 200 refused');
  ok(!S.summaryConfig({ night: { summary: { ...rules.night.summary, last_tick_local: '25:45' } } }).ok, 'invalid last hour refused');
  ok(!compose({ rules: { night: { ...rules.night, summary: { ...rules.night.summary, max_bytes: 0 } } } }).ok, 'invalid config produces no morning record');
  const hr = readFileSync(join(RES, '../helmrelease.yaml'), 'utf8');
  ok(/schedule: "\*\/15 1-5 \* \* \*"/.test(hr) && /timeZone: America\/New_York/.test(hr), 'schedule still ends at 05:45 New York');
}

section('1. quiet night and modes');
{
  const m = compose({ records: [{ pr: 4752, lane: 'LANE-A', class: 'no-cluster-effect', package: 'p' }] });
  const t = m.morning.text;
  ok(m.ok && bytes(t) <= 1000 && m.morning.lines_cut === 0, 'quiet night fits without cuts');
  ok(t === `Updates 13 Nov (dry-run): ${quietCounts}`, 'one line carries the date, mode and all zero counts', t);
  ok(lines(t).length === 1 && !/NEED YOU|FAILED|REVERTED|PR CHECKS|HELD|WAITING|UPGRADED/.test(t), 'no empty sections');
  ok(!/passed|practice|still being checked|\btick|claim|signature/.test(t), 'no passed count, zero checking count or internal descriptions');
  ok(first(compose({ mode: 'live' })) === `Updates 13 Nov: ${quietCounts}`, 'live omits the dry-run label');
  ok(!compose({ mode: 'live', verify: { a: vrec(4869, 'seerr') } }).morning.text.includes('practice'), 'practice verdicts add no wording in live mode');
  ok(first(compose({ mode: 'live', verify: { a: vrec(4869, 'seerr', { practice: false }) } })) === `Updates 13 Nov: ${quietCounts}`, 'a passed live check adds no text');
  const pending = compose({ verify: { a: vrec(1, 'p', { verdict: 'not-yet', final: false, waiting_for: ['stable'] }) } });
  ok(first(pending).endsWith(', 1 still being checked'), 'nonzero checking count appears on line 1');
  ok(pending.morning.facts.checking[0].why === 'stable', 'checking detail survives in facts');
  // OP1605: held because other apps were down too: named, once, and cut like every other row
  const heldRec = (pr, extra = {}) => vrec(pr, 'registry/app-' + pr, { verdict: 'not-yet', final: false, others_down: 4, nights: ['2026-11-13'], ...extra });
  const heldText = compose({ verify: { a: heldRec(1), b: vrec(2, 'p', { verdict: 'not-yet', final: false }) } }).morning.text;
  ok(heldText.endsWith(', 2 still being checked\nCHECKING:\n- #1 app-1: held: 4 other apps were down too'), 'an update that is held while other apps are down is named, one that only waits is not', heldText);
  const askText = compose({ verify: { a: heldRec(1, { needs_person: true, verdict: 'cannot-tell' }) } }).morning.text;
  ok(lines(askText).slice(1).join() === 'NEED YOU:,- #1 app-1: held: 4 other apps were down too; open 1 night', 'one that asks a person stands only under NEED YOU', askText);
  const heldRows = n => lines(compose({ verify: Object.fromEntries(Array.from({ length: n }, (_, i) => [`h${i}`, heldRec(100 + i)])), records: mfx.records }).morning.text);
  const rows25 = heldRows(25), from25 = rows25.indexOf('CHECKING:'), after25 = rows25.slice(from25 + 7);
  ok(rows25.slice(from25 + 1, from25 + 6).every(l => /^- #1\d\d app-1\d\d: held: 4 other apps were down too$/.test(l)) && rows25[from25 + 6] === '- 20 more held' && after25[0] === 'PR CHECKS:' && after25.join() === heldRows(0).slice(-after25.length).join(), 'of 25 held updates five are named and the rest counted; the groups below are not cut', rows25.join(' | '));
  ok(heldRows(5).filter(l => /held: 4 other/.test(l)).length === 5 && !heldRows(5).some(l => /more held/.test(l)), 'five held updates are all named');
  ok(!compose({ verify: null }).morning.text.includes('CHECKING'), 'unreadable checks name nothing');
}

section('1b. UniFi device updates that nobody installs (OP1606)');
{
  const day = n => new Date(LAST - n * 86400e3).toISOString();
  const cmData = ({ waits = [21, 6], list = 0.1, run = list, live = false } = {}) => ({
    'inventory.json': JSON.stringify([...waits.map((n, i) => ({ name: `Device ${i}`, online: true, firmwareUpdatable: true, firstSeen: day(n) })),
      { name: 'Quiet', online: true, firmwareUpdatable: false, firstSeen: null }, { name: 'Off', online: false, firmwareUpdatable: false, firstSeen: null }]),
    'last-run.json': JSON.stringify({ outcome: 'SKIP', reason: 'No current approval for an unattended device', at: day(run), live }), observed_at: day(list) });
  const last = o => lines(compose({ unifi: cmData(o) }).morning.text).at(-1);
  ok(last() === 'UniFi: 2 updates wait, oldest 21 days (practice mode)', 'updates that wait are one line, with the mode', last());
  ok(last({ waits: [7] }) === 'UniFi: 1 update waits, oldest 7 days (practice mode)' && last({ waits: [6.9] }).startsWith('Updates'), 'from 7 days on, not before');
  ok(last({ waits: [] }).startsWith('Updates') && last({ list: 1.9, waits: [2] }).startsWith('Updates'), 'nothing on offer and a list of last night add nothing');
  ok(last({ waits: [3], list: 2.5 }) === 'UniFi: 1 update waits, oldest 3 days (practice mode); list is 2 days old', 'an old list is said, also with a new update');
  ok(last({ waits: [], list: 4 }) === 'UniFi: 0 updates wait (practice mode); list is 4 days old', 'an old list without updates is not silent');
  ok(last({ run: 5 }) === 'UniFi: 2 updates wait, oldest 21 days (practice mode); last run 5 days ago', 'a new list beside an old run says so');
  ok(last({ live: true }) === 'UniFi: 2 updates wait, oldest 21 days' && last({ live: 'x' }).endsWith('(mode unknown)'), 'live has no label, an unreadable mode is unknown');
  for (const [what, unifi] of [['missing', null], ['empty', {}], ['broken', { ...cmData(), 'inventory.json': '[{' }], ['without a time', { ...cmData(), observed_at: 'soon' }]])
    ok(lines(compose({ unifi }).morning.text).at(-1) === 'UniFi: the list of device updates cannot be read', `a list that is ${what} is said, not taken for zero`);
  const f = compose({ unifi: cmData() }).morning.facts.unifi;
  ok(f.updates === 2 && f.offline === 1 && f.outcome === 'SKIP' && f.live === false && f.last_run_at && !JSON.stringify(f).includes('Device'), 'facts carry counts, times, mode and outcome, no device names', JSON.stringify(f));
  ok(compose().morning.facts.unifi === undefined, 'a caller that gives no list gets no fact and no line');

  // It may cost an UPGRADED line, never one above it. Try every length around the limit.
  const need = n => Array.from({ length: n }, (_, i) => ({ pr: 5000 + i, lane: 'LANE-B-OWNER', class: 'major', package: `package-${'x'.repeat(i % 7)}-${i}` }));
  const doc = { items: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`u${i}`, { name: `app-${i}`, to: `v1.${i}`, pr: 100 + i }])), events: Array.from({ length: 12 }, (_, i) => ev('merged', '2026-11-13T09:00:00Z', `u${i}`, 100 + i)) };
  const above = t => lines(t).filter(l => /^- #|^NEED YOU/.test(l)).join();
  let shown = 0, cutUpgrades = 0, left = 0;
  const wrong = [];
  for (let n = 0; n <= 40; n++) {
    const plain = compose({ records: need(n), doc }).morning, both = compose({ records: need(n), doc, unifi: cmData() }).morning;
    const has = both.text.includes('\nUniFi: ');
    if (has) { shown++; if (both.lines_cut > plain.lines_cut) cutUpgrades++; } else left++;
    if (above(both.text) !== above(plain.text) || both.bytes > 1000 || (!has && both.text !== plain.text)) wrong.push(n);
  }
  ok(!wrong.length && shown > 0 && cutUpgrades > 0 && left > 0, `0 to 40 NEED YOU rows: shown ${shown} times (${cutUpgrades} at the cost of an upgrade line), left out ${left} times, no row above it lost`, wrong.join());
  const order = lines(compose({ records: need(1), doc, unifi: cmData() }).morning.text).map(l => l.split(':')[0]).filter(l => !l.startsWith('- '));
  ok(order.slice(1).join() === 'NEED YOU,UniFi,UPGRADED', 'it stands between the punch list and the upgrades', order.join());
}

section('1a. work orders holding Lane A during the merge window');
{
  const candidates = Array.from({ length: 14 }, (_, i) => ({ pr: 5000 + i, lane: 'LANE-A' }));
  const claimed = ['esc-rem-010b92dc'];
  let prevText = null;
  for (let i = 0; i < 14; i++) {
    const now = at('2026-12-02T06:30:00Z') + i * 15 * 60e3;
    const { morning } = compose({ now, prevText, records: candidates, workOrders: { inWindow: true, claimed } });
    prevText = JSON.stringify(morning);
  }
  const waiting = Array.from({ length: 40 }, (_, i) => ({ pr: 5100 + i, lane: 'BLOCKED', class: 'check-failing', package: `package-${i}` }));
  const final = { now: at('2026-12-02T10:45:00Z'), records: [...candidates, ...waiting] };
  const { morning, delivery } = compose({ ...final, prevText, workOrders: { inWindow: false, claimed: [] } });
  const hold = 'Work order hold in 14/14 merge-window runs (last: esc-rem-010b92dc, 14 Lane A PRs)';
  ok(lines(morning.text)[1] === hold && delivery.morning_text === morning.text, 'all 14 observed holds reach delivery even after the order has closed');
  ok(morning.lines_cut > 0 && morning.bytes <= 1000 && morning.text.includes('40 PR check failures'), 'hold and check count survive the phone cap');
  ok(morning.facts.work_orders.last_hold.at === '2026-12-02T09:45:00.000Z', 'the last hold is from the merge window, before the delivery tick');
  const outside = compose({ ...final, prevText: null, workOrders: { inWindow: false, claimed } });
  ok(!outside.morning.text.includes('Work order hold'), 'a claimed order seen only after the merge window adds no hold');
  const next = compose({ ...final, now: at('2026-12-03T10:45:00Z'), prevText: JSON.stringify(morning), workOrders: { inWindow: false, claimed } });
  ok(!next.morning.text.includes('Work order hold'), 'last night’s held runs do not carry into a new night');

  const ids = ['wo-second', 'esc-first'];
  const lastHold = compose({ now: at('2026-12-02T08:30:00Z'), prevText: null, records: candidates, workOrders: { inWindow: true, claimed: ids } }).morning;
  const empty = compose({ now: at('2026-12-02T08:45:00Z'), prevText: JSON.stringify(lastHold), workOrders: { inWindow: true, claimed } }).morning;
  ok(empty.text.includes('1/2 merge-window runs (last: esc-first +1, 14 Lane A PRs)'), 'a run with no Lane A candidates does not count as held');
  const clear = compose({ now: at('2026-12-02T09:00:00Z'), prevText: JSON.stringify(empty), records: candidates, workOrders: { inWindow: true, claimed: [] } }).morning;
  ok(clear.text.includes('1/3 merge-window runs') && clear.text.includes('NIGHT INCOMPLETE'), 'a claim-free run updates coverage and keeps the incomplete-night warning');
  ok(JSON.stringify(clear.facts.work_orders.last_hold.ids) === '["esc-first","wo-second"]' && ids[0] === 'wo-second', 'saved facts retain both order IDs without changing the input');

  const tight = compose({
    now: at('2026-12-02T08:30:00Z'),
    prevText: null,
    records: [{ pr: 4477, lane: 'LANE-A' }],
    workOrders: { inWindow: true, claimed: ['wo-4477'] },
    rules: { ...rules, night: { ...rules.night, summary: { ...rules.night.summary, max_bytes: 200 } } },
  });
  ok(tight.morning.bytes <= 200 && first(tight) === `Updates 2 Dec (dry-run): ${quietCounts}`
    && lines(tight.delivery.morning_text).includes('NIGHT INCOMPLETE'),
    'at 200 bytes the headline and incomplete-night warning survive the hold', tight.morning.text);
  ok(tight.morning.facts.work_orders.last_hold.ids[0] === 'wo-4477', 'the hold remains in facts at the minimum cap');
}

section('2. the stored night of 18 Nov, rendered without changing its facts');
{
  const before = JSON.stringify(real18);
  const r = render(real18.facts);
  const expected = `Updates 18 Nov (dry-run): 10 in, 0 reverted, 1 failed verification, 3 need you, 2 PR check failures, 0 held, 0 waiting
NEED YOU:
- #4376 node: major
- #4758 httpcore2: v1 restart window
- #4764 av: major
FAILED:
- #4918 ytdl-sub: job failed, by update
PR CHECKS:
- #4757 antlr4-python3-runtime: check failing
- #4848 kyverno: failed after retry
UPGRADED:
- claude-code-action v1.0.281
- cloudflared 2026.11.1
- wyoming-piper 2.5.4
- audiobookshelf 2.38.0
- k... 93.4.0
- nvidia-device-plugin 0.20.2
- cilium 1.20.5
- paperless-ngx 3.5.1
- cloudna... 0.29.2
- traefik 42.4.1`;
  // The legacy record already truncated two chart names. Do not guess or special-case them.
  ok(r.text === expected, 'real sample matches the fixed template exactly', r.text);
  ok(r.cut === 0 && bytes(r.text) <= 1000, `all punch and upgrade lines fit (${bytes(r.text)} bytes)`);
  ok(real18.facts.merged.length === 11 && r.text.split('UPGRADED:\n')[1].split('\n').length === 10, '11 merges become ten name/version lines');
  ok(!r.text.includes('v1.0.280') && r.text.includes('v1.0.281'), 'newest claude-code-action target shown once');
  ok(r.text.includes('#4918 ytdl-sub: job failed, by update'), 'stored attribution preserved, with no story 879 special case');
  ok(!/practice|passed|Renovate|since |\[/.test(r.text), 'sentences, actor split, passed count and practice wording removed');
  ok(JSON.stringify(real18) === before, 'rendering does not change the stored sample or facts');
  const reversed = { ...real18.facts, merged: [...real18.facts.merged].reverse() };
  ok(render(reversed).text.includes('- claude-code-action v1.0.281') && !render(reversed).text.includes('v1.0.280'), 'newest target is chosen by time even with reverse input');
  if (SAMPLE) console.log(`\n----- real 2026-11-18 (${bytes(r.text)} bytes) -----\n${r.text}\n-----`);
}

section('2b. fresh facts shorten full names before the old name cap');
{
  const name = 'ghcr.io/prometheus-community/charts/kube-prometheus-stack';
  const doc = { events: [ev('merged', '2026-11-13T08:00:00Z', 'k', 9)], items: { k: { name, to: '93.4.0' } } };
  const m = compose({ doc });
  ok(m.morning.text.includes('- kube-prometheus-stack 93.4.0'), 'full chart name survives a registry path longer than max_name_chars');
  ok(m.morning.facts.merged[0].name === S.clean(name, 40), 'legacy name field keeps its existing cap');
  ok(m.morning.facts.merged[0].short_name === 'kube-prometheus-stack', 'additive short_name carries the intact final component');
  const verify = { a: vrec(8, name, { verdict: 'failed', attribution: 'own-regression', failing: [{ fact: 'pods', class: 'not-ready' }] }) };
  ok(compose({ verify }).morning.text.includes('#8 kube-prometheus-stack: not ready, by update'), 'failure names shorten before capping too');
  const rec = [{ pr: 10, lane: 'BLOCKED', class: 'facts-incomplete', package: name }];
  ok(compose({ records: rec }).morning.text.includes('#10 kube-prometheus-stack: facts unreadable'), 'waiting names shorten before capping too');
  const long = compose({ records: [{ ...rec[0], package: `registry/${'x'.repeat(80)}` }] }).morning;
  ok(long.facts.waits.blocked[0].short_name.length === 40 && long.text.includes('...: facts unreadable'), 'long final components remain capped');
}

section('3. waiting items, combined reasons and fixed vocabulary');
{
  const verify = {
    a: vrec(4810, 'ghcr.io/thaynes43/upgrade-agent', { verdict: 'not-yet', final: true, gave_up: true, needs_person: true, nights: ['2026-11-12', '2026-11-13'], why: 'NEEDS A PERSON: open on 2 nights; pin not built' }),
    b: vrec(4811, 'ghcr.io/thaynes43/upgrade-shepherd', { verdict: 'not-yet', final: false, pin: { state: 'awaiting' }, facts: [{ fact: 'pin', detail: 'awaiting the digest pin of upgrade-shepherd: pin PR is blocked' }] }),
  };
  const m = compose({ verify, records: mfx.records, historyNote: { needs_person: true, line: 'HISTORY NEEDS A PERSON: the backfill comparison disagrees' } });
  const t = m.morning.text;
  ok(first(m).includes('4 need you, 2 PR check failures, 0 held, 1 waiting'), 'owner and verifier decisions, history, CI failures and a pending pin have distinct counts');
  ok(t.includes('- #4810 upgrade-agent: open 2 nights; checks abandoned'), 'overdue nights and abandoned checks survive in short form');
  ok(t.includes('WAITING:\n- #4811 upgrade-shepherd: pin pending'), 'digest pin pending stays in WAITING');
  ok(t.includes('- #4757 antlr4-python3-runtime: failed after retry') && t.includes('- #4848 kyverno: failed after retry'), 'retry evidence stays on both legacy failed rows');
  ok(t.includes('- #4376 node: major') && t.includes('- #4764 av: major'), 'legacy owner decisions retain their primary class');
  ok(t.includes('- history: needs review'), 'history without a PR gets its own waiting entry');
  ok(lines(t).filter(l => l === 'NEED YOU:').length === 1, 'one waiting heading');
  ok(m.morning.facts.waits.needs_person[0].why === 'pin not built' && m.morning.facts.waits.awaiting_pin[0].why === 'pin PR is blocked', 'raw waiting explanations stay in facts');
  ok(m.morning.facts.waits.blocked.find(x => x.pr === 4757).why.includes('Build and Push ControlFoley'), 'failed workflow name stays in facts');
  // OP1631: given up only because no proof could be read: said under its own heading, and nobody is asked
  const unproved = { ...verify.a, pr: 5339, name: 'ghcr.io/dragonflydb/dragonfly', verdict: 'cannot-tell', needs_person: false, unchecked: true, why: 'COULD NOT BE CHECKED: open on 2 nights; cannot tell: image' };
  const alone = compose({ verify: { c: unproved } }), beside = compose({ verify: { a: verify.a, c: unproved } });
  ok(first(alone).endsWith(': 0 in, 0 reverted, 0 failed verification, 0 need you, 0 PR check failures, 0 held, 0 waiting, 1 could not be checked') && lines(alone.morning.text).slice(1).join('\n') === 'COULD NOT BE CHECKED:\n- #5339 dragonfly: open 2 nights', 'OP1631: an update without proof says "could not be checked" and is not in "need you"', alone.morning.text);
  ok(first(beside).includes(' 1 need you,') && first(beside).endsWith(', 1 could not be checked') && beside.morning.text.includes('NEED YOU:\n- #4810 upgrade-agent: open 2 nights; checks abandoned\nCOULD NOT BE CHECKED:\n- #5339 '), 'OP1631: beside it, one that needs a person keeps its words', beside.morning.text);
  ok(alone.morning.facts.waits.needs_person[0]?.why === 'cannot tell: image' && alone.morning.facts.waits.needs_person[0].unchecked === true && !('unchecked' in beside.morning.facts.waits.needs_person[0]), 'OP1631: the stored fact has the reason and the mark');
  ok(compose({ verify: { c: { ...unproved, verdict_at: '2026-11-11T09:00:00.000Z' } } }).morning.text === compose().morning.text, 'OP1631: it is said on one morning only');
  // OP1601: the verifier adds the apps whose check is switched off in git to a record's why
  const open = note => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`u${i}`, vrec(4900 + i, `registry/app-${i}`, { verdict: 'not-yet', final: false, needs_person: true, nights: ['2026-11-12', '2026-11-13'], why: `NEEDS A PERSON: open on 2 nights; not yet${note}` })]));
  const plain = compose({ verify: open('') }), noted = compose({ verify: open(`; not checked: switched off in git (${Array.from({ length: 40 }, (_, i) => `app-${i}`).join(', ')})`) });
  ok(noted.morning.text === plain.morning.text && bytes(noted.morning.text) <= 1000 && noted.morning.facts.waits.needs_person.every(x => /^not yet; not checked: /.test(x.why) && [...x.why].length <= rules.night.summary.max_reason_chars), 'an unchecked app in twelve reasons does not lengthen the message, and each stored reason stays within its limit', noted.morning.text);
  const own = vrec(4811, 'upgrade-shepherd', { verdict: 'not-yet', final: false, needs_person: true, nights: ['a', 'b'], pin: { state: 'awaiting' }, facts: [{ fact: 'pin', detail: 'pin PR blocked' }] });
  const both = compose({ verify: { own }, records: [{ pr: 4811, package: 'upgrade-shepherd', lane: 'LANE-B-OWNER', class: 'major' }] });
  ok(first(both).includes('1 need you'), 'overdue, pin and owner reasons count as one PR');
  ok(lines(both.morning.text).filter(l => l.startsWith('- #4811 ')).length === 1 && both.morning.text.includes('open 2 nights; pin pending; major'), 'all reasons retained on one line');
  ok(first(compose({ verify: { own }, historyNote: { needs_person: true, line: 'review' } })).includes('2 need you'), 'history remains a separate item');
  for (const [klass, reason, heading] of [
    ['checks-incomplete', 'checks pending', 'WAITING'],
    ['facts-incomplete', 'facts unreadable', 'WAITING'],
    ['prerelease', 'prerelease', 'NEED YOU'],
    ['hold', 'standing hold', 'HELD'],
    ['vet-hold', 'held by review', 'HELD'],
    ['rule-owner', 'owner decision', 'NEED YOU'],
    ['v1-restart', 'v1 restart window', 'NEED YOU'],
  ]) {
    const lane = heading === 'WAITING' ? 'BLOCKED' : 'LANE-B-OWNER';
    const sample = compose({ records: [{ pr: 1, package: 'p', lane, class: klass }] }).morning.text;
    ok(sample.includes(`\n${heading}:\n- #1 p: ${reason}`), `fixed waiting reason and section: ${klass}`);
  }
  ok(compose({ records: [{ pr: 1, package: 'p', lane: 'BLOCKED', class: 'future-class', reason: 'long explanation' }] }).morning.text.includes('WAITING:\n- #1 p: blocked'), 'unknown blocked class has a bounded fallback');
}

section('3a. five PR waits from the 19 Nov tracker facts');
{
  const input = { now: at(waits19.last_tick), prevText: JSON.stringify(real18), records: waits19.records };
  const before = JSON.stringify(input.records);
  const { morning } = compose(input);
  const expected = `Updates 19 Nov (dry-run): 0 in, 0 reverted, 0 failed verification, 1 need you, 3 PR check failures, 1 held, 0 waiting
NEED YOU:
- #4758 httpcore2: v1 restart window
PR CHECKS:
- #4757 antlr4-python3-runtime: check failing
- #4848 kyverno: failed after retry
- #4764 av: check failing; major
HELD:
- #4376 node: standing hold; major`;
  ok(morning.text === expected, 'only the restart window needs action, with CI failures and the hold at their own headings', morning.text);
  ok(morning.lines_cut === 0 && morning.bytes === bytes(morning.text), 'all five rows and both mixed findings fit');
  ok(JSON.stringify(input.records) === before, 'rendering leaves the lane records intact');
  const outsideWaits = [
    { pr: 4762, lane: 'EXCLUDED', checks: { failing: ['fixture check'] }, findings: ['LANE-B-OWNER/hold: synthetic standing hold'] },
    { pr: 4839, lane: 'LANE-B-AGENT', checks: { failing: ['fixture check'] }, findings: ['LANE-B-OWNER/vet-hold: synthetic review hold'] },
  ];
  ok(compose({ ...input, records: [...input.records, ...outsideWaits] }).morning.text === expected, 'only PRs in the digest wait set contribute to its check and hold counts');
  const primaryOnly = compose({ ...input, records: input.records.map(({ findings, ...r }) => r) }).morning;
  ok(JSON.stringify(morning.facts) === JSON.stringify(primaryOnly.facts), 'secondary findings are used for text only and leave saved facts intact');
  const major = input.records.find(r => r.pr === 4764);
  const noFindings = compose({ records: [{ ...major, findings: null, checks: { failing: ['validate (FAILURE)'] } }] });
  ok(noFindings.morning.text.includes('PR CHECKS:\n- #4764 av: check failing; major'), 'existing failing check facts cover records without findings');
  const firstWindow = input.records.find(r => r.pr === 4758);
  const secondaryWindow = compose({ records: [{ ...firstWindow, class: 'major', findings: ['LANE-B-OWNER/v1-restart: Tom picks the night'] }] });
  ok(secondaryWindow.morning.text.includes('NEED YOU:\n- #4758 httpcore2: v1 restart window; major'), 'a secondary v1 finding keeps the restart window visible');
  const pendingWindow = compose({ records: [{ ...firstWindow, checks: { pending: ['fixture job'] } }] });
  ok(first(pendingWindow).includes('0 need you') && pendingWindow.morning.text.includes('WAITING:\n- #4758 httpcore2: checks pending; v1 restart window'), 'incomplete checks stay visible beside the owner gate');
  const overdue = vrec(4764, 'av', { verdict: 'not-yet', final: false, needs_person: true, nights: ['2026-11-12', '2026-11-13'], pin: { state: 'awaiting' } });
  const escalation = compose({ records: [major], verify: { overdue } }).morning.text;
  ok(escalation.includes('NEED YOU:\n- #4764 av: open 2 nights; pin pending; check failing; major'), 'explicit verifier escalation retains its action and the other facts');
  ok(lines(escalation).filter(l => l.startsWith('- #4764 ')).length === 1, 'each waiting PR appears once even with verifier and open-PR facts');
  ok(lines(escalation)[0].includes('1 need you, 1 PR check failures'), 'the #4764 verifier escalation also contributes one known PR check failure');
  const legacy = render({ ...real18.facts, waits: { owner: [{ pr: 1, name: 'registry/pkg' }], blocked: [{ pr: 2 }] } }).text;
  ok(legacy.includes('NEED YOU:\n- #1 pkg: owner decision') && legacy.includes('WAITING:\n- #2 unknown: blocked'), 'partial saved wait fields use bounded fallbacks');
  if (SAMPLE) console.log(`\n----- five-PR fixture 2026-11-19 (${morning.bytes} bytes) -----\n${morning.text}\n-----`);
}

section('3b. classifier findings for overlapping checks and holds');
{
  // A synthetic path keeps the example independent of the shepherd ramp.
  const files = ['kubernetes/main/apps/default/synthetic/app/helmrelease.yaml'];
  const head = 'a'.repeat(40);
  const node = {
    number: 4376, author: 'app/renovate', head_sha: head, files,
    commits: [{ authors: ['renovate[bot]'] }],
    packages: [{ name: 'docker.io/library/node', update: 'major', from: '22-bookworm-slim', to: '24-bookworm-slim' }],
    checks: L.expectedChecks(files, rules).expected.map(({ workflow, check }, i) => ({
      workflow, name: check, status: 'COMPLETED', conclusion: i === 0 ? 'FAILURE' : 'SUCCESS',
      completed_at: new Date(LAST).toISOString(),
    })),
  };
  const holdRules = [{ matchPackageNames: ['docker.io/library/node'], allowedVersions: '<23' }];
  const vet_markers = [{ author: 'haynes-ops-bot[bot]', sha: head, verdict: 'HOLD' }];
  const standing = L.classify(node, rules, { now: LAST, holdRules });
  const review = L.classify({ ...node, number: 6001, vet_markers }, rules, { now: LAST });
  const both = L.classify({ ...node, number: 6002, vet_markers }, rules, { now: LAST, holdRules });
  const overdue = vrec(review.pr, 'node', { verdict: 'not-yet', needs_person: true, nights: ['2026-11-12', '2026-11-13'] });
  const m = compose({ records: [standing, review, both], verify: { overdue } });
  ok(first(m).endsWith('1 need you, 3 PR check failures, 3 held, 0 waiting'), 'standing and review holds count once per PR alongside failed checks', first(m));
  const expectedRows = `NEED YOU:
- #6001 node: open 2 nights; check failing; held by review; major
PR CHECKS:
- #4376 node: check failing; standing hold; major
- #6002 node: check failing; standing hold; held by review; major`;
  ok(lines(m.morning.text).slice(1).join('\n') === expectedRows, 'the verifier escalation and failed checks keep their sections and one row per PR', m.morning.text);
}

section('3c. failed checks, attribution and every ownership outcome');
{
  const failed = (pr, extra = {}) => vrec(pr, `registry/pkg-${pr}`, { verdict: 'failed', attribution: 'own-regression', failing: [{ fact: 'helmreleases', class: 'not-applied' }], ...extra });
  const t = (rec, claim) => compose({ verify: { a: rec }, claims: claim ? [{ pr: rec.pr, ...claim }] : [] }).morning.text;
  ok(t(failed(1)).includes('- #1 pkg-1: rollout failed, by update'), 'attributed rollout failure');
  ok(t(failed(1, { attribution: 'cannot-tell-which-change' })).includes('rollout failed, cause unclear'), 'unattributed failure does not blame the update');
  ok(t(failed(1, { attribution: null })).includes('cause unclear'), 'missing attribution is explicitly unclear');
  ok(t(failed(1), { outcome: 'claimed' }).includes('; lane owns fix'), 'claimed, working');
  ok(t(failed(1), { outcome: 'claimed', lane_state: 'reverting' }).includes('; lane reverting'), 'reverting only when the claim says so');
  ok(t(failed(1), { outcome: 'triage-holds' }).includes('; triage owns fix'), 'triage holder');
  ok(t(failed(1), { outcome: 'lost', holder: 'triage' }).includes('; triage owns fix'), 'lost to triage');
  ok(t(failed(1), { outcome: 'lost' }).includes('; fix unclaimed'), 'lost without a holder is unclaimed');
  ok(t(failed(1), { outcome: 'lane-holds' }).includes('; lane fixing another update'), 'lane holder with another update');
  ok(t(failed(1), { outcome: 'budget-exhausted' }).includes('; fix budget spent; no revert this run'), 'spent budget and no revert both stated');
  const unreadable = t(failed(1), { outcome: 'unreadable' });
  ok(lines(unreadable)[1] === 'UNREADABLE: owner #1' && unreadable.includes('; owner unreadable'), 'unreadable ownership is trouble immediately after line 1 too');
  for (const outcome of ['not-own-regression', 'would-claim', 'not-in-set']) ok(t(failed(1), { outcome }).includes('; fix unclaimed'), `${outcome}: no automatic fix claimed`);
  ok(S.claimWords(null) === '', 'no claim adds no invented owner');
  ok(!/practice|\[|signature|claim/.test(t(failed(1), { outcome: 'claimed' })), 'failure line has no practice or internal prose');
  ok(t(failed(1)).includes('\nFAILED:\n') && first(compose({ verify: { a: failed(1) } })).includes('1 failed'), 'failure heading and count agree');
  for (const [klass, words] of Object.entries({ 'job-failed': 'job failed', 'crash-loop': 'pods crashing', 'critical-alert': 'critical alert', 'wrong-image': 'wrong image', churn: 'pods replaced', 'restart-growth': 'restarts growing', 'not-ready': 'not ready', 'image-pull': 'image pull failed', 'pin-timeout': 'pin timed out', unknown: 'checks failed' })) {
    ok(t(failed(1, { failing: [{ fact: 'pods', class: klass }] })).includes(`: ${words}, by update`), `fixed failure reason: ${klass}`);
  }
  ok(t(failed(1, { failing: [{ fact: 'pods', class: 'crash-loop' }, { fact: 'jobs', class: 'job-failed' }] })).includes('job failed, pods crashing, by update'), 'multiple failure categories stay visible');
}

section('3d. final practice escalations and the digest window');
{
  const old = '2026-11-12T10:30:00.000Z';
  const overdue = { verdict: 'cannot-tell', needs_person: true, nights: ['2026-11-12', '2026-11-13'], verdict_at: old, verdict_since: old };
  const gaveUp = { ...overdue, gave_up: true };
  const verify = {
    oldPractice: vrec(1, 'old-practice', gaveUp),
    recentPractice: vrec(2, 'recent-practice', { ...gaveUp, verdict_at: '2026-11-13T10:30:00.000Z' }),
    openPractice: vrec(3, 'open-practice', { ...overdue, final: false }),
    live: vrec(4, 'live', { ...overdue, practice: false }),
  };
  const records = [{ pr: 5, lane: 'LANE-B-OWNER', class: 'major', package: 'owner' }];
  const { facts, text } = compose({ verify, records }).morning;
  ok(facts.waits.needs_person.map(r => r.pr).join() === '2,3,4' && facts.waits.owner[0]?.pr === 5, 'stored waits keep recent practice, open practice, live and owner escalations');
  ok(!text.includes('#1 ') && text.includes(`NEED YOU:
- #2 recent-practice: open 2 nights; checks abandoned
- #3 open-practice: open 2 nights
- #4 live: open 2 nights
- #5 owner: major`), 'NEED YOU drops only the practice escalation finalized before the window');

  const legacy = compose({ verify: { oldPractice: { ...verify.oldPractice, verdict_at: undefined } } }).morning;
  ok(legacy.facts.waits.needs_person[0]?.pr === 1 && legacy.text.includes('NEED YOU:\n- #1 old-practice:'), 'a final practice escalation without a finalization timestamp stays visible');
}

section('4. reverts and fixed section order');
{
  const doc = { events: [ev('revert-merged', '2026-11-13T06:00:00Z', 'x', 4950), ev('recovery-verified', '2026-11-13T07:00:00Z', 'x', 4950), ev('revert-merged', '2026-11-13T06:30:00Z', 'y', 4951), ev('recovery-failed', '2026-11-13T07:30:00Z', 'y', 4951, { reason: 'traefik still crash-looping\nafter the revert' }), ev('revert-merged', '2026-11-13T10:00:00Z', 'z', 4952)], items: { x: { name: 'registry/seerr', to: 'v3.5.2' }, y: { name: 'registry/traefik', to: '42.5.0' }, z: { name: 'piper', to: '2.5.3' } } };
  const m = compose({ doc });
  const t = m.morning.text;
  ok(first(m).includes('3 reverted'), 'one revert per item, not one per recovery event');
  ok(t.includes('- #4950 seerr v3.5.2: recovered'), 'recovered revert with version');
  ok(t.includes('- #4951 traefik 42.5.0: not recovered; pods crashing'), 'unrecovered revert and failure category');
  ok(t.includes('- #4952 piper 2.5.3: recovery unchecked'), 'unchecked recovery remains distinct');
  ok(m.morning.facts.reverted.length === 3 && m.morning.facts.reverted.find(r => r.pr === 4951).reason === 'traefik still crash-looping after the revert', 'full recovery reason remains in facts');
  const mergedAndReverted = compose({ doc: { ...doc, events: [ev('merged', '2026-11-13T06:15:00Z', 'y', 4949), ...doc.events] } }).morning;
  ok(mergedAndReverted.text.includes('- traefik 42.5.0: reverted') && lines(mergedAndReverted.text)[0].includes('1 in, 3 reverted'), 'a merged then reverted target is marked, with activity counts intact');
  ok(mergedAndReverted.facts.reverted.find(x => x.name === 'registry/traefik').reverted_at === '2026-11-13T06:30:00Z', 'revert time kept separately from the later recovery verdict');
  const remerged = compose({ doc: { ...doc, events: [ev('merged', '2026-11-13T06:15:00Z', 'y', 4949), ...doc.events, ev('merged', '2026-11-13T07:00:00Z', 'y', 4960)] } }).morning;
  ok(remerged.text.includes('UPGRADED:\n- traefik 42.5.0') && !remerged.text.includes('42.5.0: reverted'), 'a later re-merge is not mislabeled by a recovery verdict after it');
  const legacyRevert = structuredClone(mergedAndReverted.facts);
  for (const x of legacyRevert.reverted) delete x.reverted_at;
  ok(render(legacyRevert).text.includes('- traefik 42.5.0: reverted'), 'legacy revert facts still mark a reverted target using their existing timestamp');
  const facts = structuredClone(real18.facts);
  facts.reverted = m.morning.facts.reverted;
  const all = render(facts).text;
  const headings = lines(all).filter(l => l.endsWith(':'));
  ok(headings.join(' ') === 'NEED YOU: FAILED: REVERTED: PR CHECKS: UPGRADED:', 'verification failures and reverts precede routine PR checks and upgrades');
}

section('4a. a failed merge that stays in place, and the pilot of the night (OP556)');
{
  const items = { k: { name: 'ghcr.io/home-operations/kromgo', to: '1.0.1', pr: 5617 } };
  const held = (state = 'escalated') => [{ item: 'k', pr: 5617, state }], RELEASE = '; lane held; needs release file';
  const gaveUp = (cls, o = {}, when = '2026-11-13T06:00:00Z') => compose({ mode: 'live', doc: { events: [ev('escalated', when, 'k', 5617, { class: cls })], items }, held: held(), ...o }).morning.text;
  for (const [cls, words] of [['revert-time-box', ': the lane ran out of time'], ['cannot-tell-which-change', ': cause unclear'], ['revert-pr-closed', ': its revert PR was closed'], ['revert-write-denied', ': GitHub refused the revert'], ['new-class', '']]) {
    const t = gaveUp(cls);
    ok(lines(t)[0].includes(' 1 need you') && lines(t).slice(1).join('\n') === `NEED YOU:\n- #5617 kromgo: failed, NOT taken back${words}${RELEASE}`, `a given-up revert (${cls}) needs the reader`, t);
  }
  ok(gaveUp('revert-time-box', { held: [] }) === `Updates 13 Nov: ${quietCounts}`, 'settled by a person since: nothing is left to say');
  ok(gaveUp('revert-time-box', {}, '2026-10-01T06:00:00Z') === gaveUp('revert-time-box'), 'OP1600: one given up long before the message\'s span is said every morning, for as long as it holds the lane');
  ok(lines(compose({ mode: 'live', doc: { events: [], items }, held: held() }).morning.text)[2] === `- #5617 kromgo: not settled${RELEASE}`, 'OP1600: and when its event has left the history');
  ok(gaveUp('replaced', { held: held('closed') }).includes('- #5617 kromgo: replaced by a later merge; closed, lane still held; see runbook'), 'OP1600: closed by a person, which does not release the lane', gaveUp('replaced', { held: held('closed') }));
  // OP1604: what became of the reviewed file that releases it
  const filed = (release, state) => lines(gaveUp('replaced', { held: [{ ...held(state)[0], release }] }))[2];
  ok(filed('refused') === '- #5617 kromgo: replaced by a later merge; lane held; release refused' && filed('waits') === '- #5617 kromgo: replaced by a later merge; lane held; release waits' && filed(undefined) === `- #5617 kromgo: replaced by a later merge${RELEASE}`,
    'OP1604: the file is missing, was refused, or waits for a fact', JSON.stringify([filed('refused'), filed('waits'), filed(undefined)]));
  ok(filed('waits', 'merge_unknown').endsWith('merge unknown, lane still held; see runbook'), 'OP1604: a file releases no other state');
  const unread = compose({ mode: 'live', doc: { events: [], items }, held: held('merge_unknown') }).morning.text;
  ok(lines(unread)[0].includes(' 1 need you') && lines(unread)[2] === '- #5617 kromgo: not settled; merge unknown, lane still held; see runbook', 'OP1600: a merge whose outcome was never read is said too', unread);
  const twice = compose({ mode: 'live', held: held(), doc: { events: [ev('escalated', '2026-11-13T05:00:00Z', 'k', 5617, { class: 'replaced' }), ev('escalated', '2026-11-13T06:00:00Z', 'k', 5617, { class: 'revert-time-box' })], items } }).morning.text;
  ok(lines(twice)[2] === `- #5617 kromgo: failed, NOT taken back: the lane ran out of time${RELEASE}`, 'OP1600: of two such events the newest one is said', twice);
  const sick = compose({ mode: 'live', held: held(), doc: { events: [ev('revert-merged', '2026-11-13T06:00:00Z', 'k', 5617), ev('recovery-failed', '2026-11-13T07:00:00Z', 'k', 5617, { reason: 'not-ready' })], items } }).morning.text;
  ok(sick.includes('1 reverted') && sick.includes(`NEED YOU:\n- #5617 kromgo: taken back, but still not healthy${RELEASE}`) && !/NOT taken back/.test(sick), 'a revert that did not help needs the reader too, and is not called missing', sick);
  const unproved = compose({ mode: 'live', held: held(), doc: { events: [ev('revert-merged', '2026-11-13T06:00:00Z', 'k', 5617), ev('recovery-failed', '2026-11-13T07:00:00Z', 'k', 5617, { class: 'recovery-not-proved', reason: 'NEEDS A PERSON: 2 nights without a verdict' })], items } }).morning.text;
  ok(unproved.includes(`NEED YOU:\n- #5617 kromgo: taken back, recovery not confirmed${RELEASE}`) && /REVERTED:\n- #5617 kromgo 1\.0\.1: recovery not confirmed/.test(unproved) && !/not healthy|not recovered/.test(unproved), 'a recovery that was never proved is not called unhealthy, in both places', unproved);
  for (const [state, open] of [['failed', true], ['reverting', true], ['reverted_unverified', false], ['merged_unverified', false], ['awaiting_pin', false]]) {
    const t = compose({ mode: 'live', doc: { events: [], items }, owed: [{ pr: 5617, state }] }).morning.text;
    ok(t.includes('- #5617 kromgo: failed, NOT taken back yet') === open && !t.includes('lane held') && lines(t)[0].includes(`${open ? 1 : 0} need you`), `the lane's merge in state ${state} ${open ? 'needs' : 'does not need'} the reader`, t);
  }
  ok(lines(gaveUp('revert-time-box', { owed: [{ pr: 5617, state: 'failed' }] })).filter(l => l.includes('#5617')).length === 1, 'one change, one line');
  const long = gaveUp('revert-time-box', { records: Array.from({ length: 60 }, (_, n) => ({ pr: 4000 + n, lane: 'LANE-B-OWNER', class: 'major', package: `package-${n}` })) });
  ok(bytes(long) <= 1000 && long.includes('- #5617 kromgo: failed, NOT taken back') && lines(long)[0].includes('61 need you'), 'a long message keeps it: it is the first line of NEED YOU');

  const night = (pilotNight, o = {}) => compose({ mode: 'live', doc: { events: [], items, meta: {} }, prevText: null, pilotNight, ...o });
  const pilot = (o = {}) => ({ pr: 5617, name: items.k.name, in_time: true, late: false, why: 'settle gate: cilium is settling', ...o });
  const line = m => lines(m.morning.text).find(l => l.startsWith('Pilot ')) ?? null;
  const early = night(pilot()), next = o => night(pilot(o), { prevText: JSON.stringify({ ...early.morning, night: '2026-11-13' }) });
  ok(line(early) === 'Pilot #5617 kromgo: not merged; settle gate: cilium is settling' && lines(early.morning.text)[0].includes('0 need you'), 'a pilot that did not merge: one line with the reason, no action asked', early.morning.text);
  // the real text of the refusal, as the verifier writes it: the numbers survive the cut
  const KROMGO = 'kubernetes/main/apps/observability/kromgo';
  const open = (...prs) => V.openMergesRefusal({ doc: { events: [], items: {} }, memory: null, rules, scope: { targets: [KROMGO], own: ['observability/kromgo'], chain_paths: [] },
    recent: { complete: true, commits: prs.map(pr => ({ sha: String(pr).repeat(10), pr, at: '2026-11-12T14:01:08Z', files: [`${KROMGO}/app/helmrelease.yaml`] })) } });
  ok(line(night(pilot({ why: open(5523) }))) === 'Pilot #5617 kromgo: not merged; #5523 reaches the pinned target and has no final verdict yet (not judged)', 'an earlier merge that holds the pilot is named in its line, uncut', line(night(pilot({ why: open(5523) }))));
  ok(line(night(pilot({ why: open(5523, 5527, 5610) }))) === 'Pilot #5617 kromgo: not merged; #5523, #5527, #5610 reach the pinned target and have no final verdict yet (not judged)', 'three of them too', line(night(pilot({ why: open(5523, 5527, 5610) }))));
  ok(line(next({ in_time: false, why: 'outside the merge window (01:30-04:45)' })) === line(early) && line(next({ late: true, why: 'too late' })) === line(early) && line(next({ why: 'checks failed' })) === 'Pilot #5617 kromgo: not merged; checks failed', 'only a later reason from the pilot\'s time replaces it');
  ok(line(night(pilot({ in_time: false, why: 'outside' }))) === 'Pilot #5617 kromgo: not merged; no run checked it in its time' && line(night(pilot({ late: true, why: 'too late' }))) === 'Pilot #5617 kromgo: not merged; too late', 'no run in its time, and a run that only came too late');
  ok(line(night(pilot({ name: null }))) === line(early), 'a pilot no longer in the open list keeps its name from the history');
  ok(line(night(pilot(), { doc: null })) === 'Pilot #5617 kromgo: not known whether it merged', 'with the history unreadable it claims nothing');
  const slot = (state, at = '2026-11-13T07:00:00.000Z') => ({ events: [], items, meta: { pilot: { pr: 5617, at, state } } });
  ok(line(night(pilot(), { doc: slot('reserved') })) === 'Pilot #5617 kromgo: the answer to its merge call is not known yet' && line(night(pilot(), { doc: slot('merged') })) === null && line(night(pilot(), { doc: slot('no-merge') })) === line(early), 'the night\'s slot decides: unknown, merged, not merged');
  ok(line(night(pilot(), { doc: { events: [ev('merged', '2026-11-13T08:00:00Z', 'k', 5617)], items, meta: {} } })) === null, 'merged by anyone: no such line');
  ok(line(night(undefined)) === null && !('pilot_night' in night(undefined).morning.facts), 'no pilot this night: no line and no fact');
}

section('4b. an update that a later merge replaced (OP1600)');
{
  const pkg = 'docker.io/openproject/openproject', gone = (o = {}) => vrec(5166, pkg, { verdict: 'replaced', replaced_by: [{ name: pkg, to: '18.0.3-slim', pr: 5643, sha: '7'.repeat(40) }], ...o });
  const items = { k: { name: pkg, to: '17.9.12-slim', pr: 5166 }, n: { name: pkg, to: '18.0.3-slim', pr: 5643 } };
  const events = [ev('merged', '2026-11-13T06:00:00Z', 'k', 5166)];
  const m = compose({ doc: { events, items }, verify: { k: gone() } }).morning;
  ok(m.text === `Updates 13 Nov (dry-run): ${quietCounts.replace('0 in', '1 in')}\nUPGRADED:\n- openproject 17.9.12-slim: replaced by 18.0.3-slim`, 'said on its own upgrade line: no failure, nothing for the reader, not still being checked', m.text);
  ok(m.facts.replaced[0].pr === 5166 && m.facts.replaced[0].by_pr === 5643 && m.facts.failed.length === 0 && m.facts.checking.length === 0, 'the facts name the later merge', JSON.stringify(m.facts.replaced));
  const newer = compose({ doc: { events: [...events, ev('merged', '2026-11-13T07:00:00Z', 'n', 5643)], items }, verify: { k: gone() } }).morning.text;
  ok(newer.endsWith('UPGRADED:\n- openproject 18.0.3-slim'), 'with the later merge in the same message, its own line says it', newer);
  ok(!('replaced' in compose({ verify: { k: gone({ verdict_at: '2026-11-11T06:00:00Z' }) } }).morning.facts) && !('replaced' in compose().morning.facts), 'one from before the message\'s span is not repeated, and a night without one has no new field');
  const ownOne = (now, prev = '2026-11-12T10:45:00.000Z') => compose({ now, prevText: JSON.stringify({ ...PREV, composed_at: prev }), mode: 'live', held: [{ item: 'k', pr: 5166, state: 'escalated' }], doc: { events: [...events, ev('escalated', '2026-11-13T08:00:00Z', 'k', 5166, { class: 'replaced' })], items }, verify: { k: gone({ practice: false }) } }).morning.text;
  const own = ownOne(at('2026-11-13T10:45:04Z')), next = ownOne(at('2026-11-14T10:45:04Z'), '2026-11-13T10:45:04.000Z');
  ok(lines(own)[0].includes('0 reverted, 0 failed verification, 1 need you') && own.includes('NEED YOU:\n- #5166 openproject: replaced by a later merge; lane held; needs release file') && !/NOT taken back|FAILED|close/.test(own), 'the lane\'s own one names the step that releases the lane, and is not called failed', own);
  ok(lines(next)[0].startsWith('Updates 14 Nov') && lines(next)[0].includes('1 need you') && lines(next).slice(1).join('\n') === 'NEED YOU:\n- #5166 openproject: replaced by a later merge; lane held; needs release file', 'and the second morning says it again', next);
  const built = compose({ doc: { events, items }, verify: { k: gone({ replaced_by: [{ name: pkg, to: 'a newer build', pr: 5643 }] }) } }).morning.text;
  ok(built.endsWith('- openproject 17.9.12-slim: replaced by a newer build'), 'an own image: a newer build', built);
  const many = Array.from({ length: 60 }, (_, n) => ({ id: `m${n}`, pr: 6000 + n }));
  const long = compose({ doc: { events: many.map(x => ev('merged', '2026-11-13T06:00:00Z', x.id, x.pr)), items: Object.fromEntries(many.map(x => [x.id, { name: `package-${x.pr}`, to: '1.0.0', pr: x.pr }])) }, verify: Object.fromEntries(many.map(x => [x.id, gone({ pr: x.pr, name: `package-${x.pr}`, replaced_by: [{ to: '9'.repeat(200), pr: 1 }] })])) }).morning;
  ok(long.bytes <= 1000 && long.lines_cut > 0 && lines(long.text).every(l => l.length < 120), 'the byte limit holds, and a long version is cut', `${long.bytes}`);
}

section('5. finish by the last local tick, including DST');
{
  const start = compose({ prevText: JSON.stringify(PREV), now: at('2026-11-13T06:00:00Z') });
  ok(start.morning.ticks_completed === 1 && !start.morning.finished, 'first tick resets the counter and is incomplete');
  ok(lines(start.morning.text)[1] === 'NIGHT INCOMPLETE', 'incomplete night directly below summary');
  const later = compose({ prevText: JSON.stringify(start.morning), now: at('2026-11-13T07:30:00Z') });
  ok(later.morning.ticks_completed === 2 && later.morning.window_from === start.morning.window_from, 'same night increments ticks and keeps the window');
  ok(later.delivery.morning_last_tick === '02:30' && later.delivery.morning_last_tick_expected === '05:45', 'delivery retains the last and expected tick');
  ok(compose().morning.finished && !compose().morning.text.includes('INCOMPLETE'), '05:45 finishes without a trouble line');
  const spring = compose({ now: at('2026-03-08T09:45:04Z'), prevText: JSON.stringify({ ...SAME, night: '2026-03-08', ticks_completed: 15 }) });
  ok(spring.morning.finished && spring.morning.ticks_completed === 16 && first(spring).startsWith('Updates 8 Mar'), 'spring forward: 16 ticks, finished');
  const fall = compose({ now: at('2026-11-01T10:45:04Z'), prevText: JSON.stringify({ ...SAME, night: '2026-11-01', ticks_completed: 23 }) });
  ok(fall.morning.finished && fall.morning.ticks_completed === 24 && !fall.morning.text.includes('INCOMPLETE'), 'fall back: 24 ticks, finished');
  ok(compose({ prevText: '{garbage' }).morning.ticks_completed === 1 && compose({ prevText: null }).ok, 'missing or unreadable previous record starts anew');
}

section('6. byte limit: upgrades go before any punch-list item');
{
  const facts = structuredClone(real18.facts);
  facts.merged = Array.from({ length: 30 }, (_, i) => ({ pr: 6000 + i, name: `registry/package-${i}`, to: '123.456.789', at: real18.composed_at }));
  const r = render(facts, { ...rules.night.summary, max_bytes: 450 });
  const t = r.text;
  ok(bytes(t) <= 450 && r.cut > 0 && /\n\+\d+ more$/.test(t), 'overflow fits with a short cut marker');
  ok(facts.waits.blocked.every(x => t.includes(`#${x.pr} `)) && facts.waits.owner.every(x => t.includes(`#${x.pr} `)) && t.includes('#4918 ytdl-sub'), 'the entire punch list survives upgrade truncation');
  const keptUpgrades = (t.split('UPGRADED:\n')[1] || '').split('\n').filter(l => l.startsWith('- ')).length;
  ok(Number(/\+(\d+) more$/.exec(t)[1]) === 30 - keptUpgrades, 'marker counts omitted upgrades, excluding the heading');
  ok(lines(t)[0].includes('30 in'), 'summary keeps the total, including upgrades represented by the cut marker');
  ok(!/UPGRADED:\n\+/.test(t), 'no dangling upgraded heading');
  ok(facts.merged.length === 30, 'full list retained in facts');
  const dense = compose({ records: [
    { pr: 4999, lane: 'BLOCKED', class: 'facts-incomplete', package: 'registry/unreadable' },
    ...Array.from({ length: 26 }, (_, i) => ({ pr: 5000 + i, lane: 'LANE-B-OWNER', class: 'major', package: `registry/synthetic-major-update-${i}` })),
  ] }).morning;
  ok(dense.bytes <= 1000 && dense.lines_cut > 0 && !dense.text.includes('- #4999 '), 'the dense list cuts the unreadable PR row at the deployed cap');
  ok(lines(dense.text)[1] === 'UNREADABLE: PR #4999' && lines(dense.text)[0].includes('26 need you, 0 PR check failures, 0 held, 1 waiting'), 'the unreadable PR remains visible above the dense list');
  const big = compose({ records: Array.from({ length: 40 }, (_, i) => ({ pr: 5000 + i, lane: 'BLOCKED', class: 'facts-incomplete', package: `registry/package-${i}` })), doc: doc13, verify: verified13 }).morning;
  ok(bytes(big.text) <= 1000 && big.text.includes('5 in') && big.text.includes('0 need you') && big.text.includes('40 waiting'), 'even an oversized punch list keeps all counts');
  ok(!big.text.includes('UPGRADED:') && big.lines_cut > 0, 'no upgrade survives once a punch-list entry must be cut');
  ok(big.facts.waits.blocked.length === 40 && big.facts.merged.length === 5, 'facts keep all cut entries');
  const whole = S.fit(['summary', 'NEED YOU:', '- #1 p: major', 'UPGRADED:', ...Array.from({ length: 12 }, (_, i) => `- p${i} ${'x'.repeat(60)}`)], 90);
  ok(whole.text.includes('- #1 p: major') && !whole.text.includes('UPGRADED:\n+'), 'heading goes with its last omitted entry');
  const fx = S.fit(['x'.repeat(1200), 'y'], 1000);
  ok(bytes(fx.text) <= 1000 && fx.text.endsWith('\n+1 more'), 'oversized first line has a bounded fallback');
  const u = S.fit(['é'.repeat(600), 'z'], 1000);
  ok(bytes(u.text) <= 1000 && !u.text.includes('\ufffd') && u.text.endsWith('\n+1 more'), 'UTF-8 byte limit never splits a character');
  const under = S.fit(['summary', 'UPGRADED:', '- p 1'], 1000);
  ok(under.cut === 0 && under.text === 'summary\nUPGRADED:\n- p 1', 'fitting text is unchanged');
  const capped = (input, max_bytes) => compose({ ...input, rules: { ...rules, night: { ...rules.night, summary: { ...rules.night.summary, max_bytes } } } }).morning;
  const outage = vrec(4901, 'registry/café', { verdict: 'failed', practice: false, attribution: 'own-regression', failing: [{ fact: 'pods', class: 'crash-loop' }] });
  const claims = [{ pr: 4901, outcome: 'unreadable' }];
  const tight = capped({ claims, verify: { outage } }, 200);
  ok(tight.bytes === 200 && tight.lines_cut === 0, 'the compact warning and lone outage fit in exactly 200 UTF-8 bytes');
  ok(lines(tight.text)[0].includes('1 failed verification') && lines(tight.text).slice(1).join('\n') === 'UNREADABLE FACTS\nFAILED:\n- #4901 café: pods crashing, by update; owner unreadable', 'the tight digest keeps the coverage flag and the only outage detail');
  const longer = capped({ claims, verify: { outage: { ...outage, name: 'registry/café-status' } } }, 200);
  ok(longer.bytes <= 200 && lines(longer.text)[1] === 'UNREADABLE: owner #4901' && longer.text.endsWith('\n+1 more'), 'the detailed warning stays when the compact warning cannot save the outage detail');
  const multiple = {
    claims: [{ pr: 4902, outcome: 'unreadable' }],
    verify: {
      outage: { ...outage, name: 'registry/café-api' },
      another: { ...outage, pr: 4902, name: 'registry/worker' },
    },
  };
  const keptOutage = 'FAILED:\n- #4901 café-api: pods crashing, by update\n+1 more';
  const twoTight = capped(multiple, 200);
  ok(twoTight.bytes === 194 && twoTight.lines_cut === 1 && lines(twoTight.text)[0].includes('2 failed verification'), 'at 200 bytes the two-failure digest keeps the total and cuts one row', twoTight.text);
  ok(lines(twoTight.text).slice(1).join('\n') === `UNREADABLE FACTS\n${keptOutage}`, 'at 200 bytes compact coverage restores the first outage row', twoTight.text);
  const majorWaits = Array.from({ length: 16 }, (_, i) => ({
    pr: 5000 + i, lane: 'LANE-B-OWNER', class: 'major', package: `registry/synthetic-major-image-component-${i + 3}`,
  }));
  const twoBusy = compose({ ...multiple, records: majorWaits }).morning;
  ok(twoBusy.bytes === 998 && twoBusy.lines_cut === 1 && lines(twoBusy.text)[0].includes('2 failed verification, 16 need you'), 'at the deployed cap the two-failure digest keeps both totals and cuts one row', twoBusy.text);
  ok(lines(twoBusy.text)[1] === 'UNREADABLE FACTS' && twoBusy.text.endsWith(keptOutage) && majorWaits.every(x => twoBusy.text.includes(`- #${x.pr} `)), 'at the deployed cap compact coverage restores an outage and keeps all 16 owner waits', twoBusy.text);
  for (const pendingApproval of [null, [], ['home-assistant to 2026.12.2']]) {
    const withPending = [
      capped({ claims, verify: { outage }, pendingApproval }, 200),
      capped({ ...multiple, pendingApproval }, 200),
      compose({ ...multiple, records: majorWaits, pendingApproval }).morning,
    ];
    ok(withPending.every((record, i) => record.text === [tight, twoTight, twoBusy][i].text
      && record.facts.renovate_pending_approval.count === (pendingApproval?.length ?? null)),
    `dashboard count ${pendingApproval?.length ?? 'unknown'} stays in facts when critical text fills the cap`);
  }
  const busy = {
    now: at('2026-11-13T10:30:00Z'),
    doc: null,
    claims,
    verify: {
      outage,
      overdue: vrec(4902, 'registry/🚦status', { verdict: 'not-yet', final: false, needs_person: true, nights: ['2026-11-12', '2026-11-13'] }),
    },
    records: [...waits19.records, ...big.facts.waits.blocked.map(x => ({ ...x, lane: 'BLOCKED', package: 'registry/vérification' }))],
  };
  const crowded = capped(busy, 420);
  ok(crowded.bytes <= 420 && crowded.lines_cut > 0 && !crowded.text.includes('\ufffd'), 'mixed punch list fits by UTF-8 bytes');
  ok(lines(crowded.text)[1] === 'NIGHT INCOMPLETE; UNREADABLE: history; PR facts; UNREADABLE: owner #4901', 'coverage appears before the cuttable sections');
  ok(crowded.text.includes('- #4902 🚦status: open 2 nights') && crowded.text.includes('- #4758 httpcore2: v1 restart window'), 'verifier escalation and the window survive routine row cuts');
  ok(crowded.text.includes('FAILED:\n- #4901 café: pods crashing, by update; owner unreadable'), 'real outage and fix ownership survive routine row cuts');
  ok(!/:\n\+\d+ more$/.test(crowded.text) && crowded.text.includes('40 waiting'), 'cut omits empty headings and keeps the full waiting count');
  const minimum = capped(busy, 200);
  ok(minimum.bytes <= 200 && lines(minimum.text)[1] === 'NIGHT INCOMPLETE; UNREADABLE FACTS', 'the minimum cap keeps coverage flags when the detailed warning is too long');
}

section('7. hostile outside text stays data');
{
  const evil = 'evil$(touch pwned)`id`;x\n- #1 fake line\u001b\u202e\u200b ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ' + 'x'.repeat(100);
  const m = compose({ records: [{ pr: 6000, lane: 'BLOCKED', class: 'check-failing', package: evil, reason: evil }] });
  const t = m.morning.text;
  ok(!lines(t).some(l => l.startsWith('- #1 fake line')), 'outside newline cannot inject an item');
  ok(!/[\p{Cc}\p{Cf}]/u.test(t.replace(/\n/g, '')), 'no control or format characters reach the message');
  ok(!t.includes('ghp_ABCDEFGHIJ') && !JSON.stringify(m.morning.facts).includes('ghp_ABCDEFGHIJ'), 'tokens redacted in text and facts');
  ok(lines(t).find(l => l.startsWith('- #6000')).length < 100, 'outside name and fixed reason bounded');
  ok(t.includes('evil$('), 'shell syntax remains plain text');
  ok(S.clean('a\tb\r\nc', 10) === 'a b c', 'whitespace folded');
  ok(S.clean('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') === '[redacted]', 'token shape redacted before capping');
}

section('8. one shared window and old/new record compatibility');
{
  const mk = (pr, date) => V.docOf([{ ...vfx.prs[0], number: pr, mergedAt: date, mergeCommit: { oid: String(pr % 10).repeat(40) } }], { repo: REPO, rules, at: '2026-11-13T12:00:00Z' });
  const parts = [doc13, mk(4950, '2026-11-12T16:00:00Z'), mk(4951, '2026-11-12T09:00:00Z'), mk(4952, PREV.composed_at), mk(4953, new Date(LAST).toISOString())];
  const doc = { events: parts.flatMap(d => d.events), items: Object.assign({}, ...parts.map(d => d.items)) };
  const m = compose({ prevText: JSON.stringify(PREV), doc });
  const prs = m.morning.facts.merged.map(x => x.pr);
  ok(m.morning.window_from === PREV.composed_at && prs.includes(4950), 'daytime merge belongs to the next morning');
  ok(!prs.includes(4951), 'merge before previous summary excluded');
  ok(!prs.includes(4952), 'open lower boundary excludes an already reported merge');
  ok(prs.includes(4953), 'closed upper boundary includes the current tick');
  ok(Date.parse(compose({ prevText: null }).morning.window_from) === LAST - 24 * 3600e3, 'no previous record: 24-hour fallback');
  const noHistory = compose({ doc: null }).morning;
  ok(lines(noHistory.text)[1] === 'UNREADABLE: history' && noHistory.facts.unreadable.length === 1, 'unreadable history directly below summary');
  ok(lines(noHistory.text)[0].includes('? in, ? reverted'), 'unknown history counts never claim zero');
  const noChecks = compose({ verify: null }).morning.text;
  ok(lines(noChecks)[1] === 'UNREADABLE: checks' && lines(noChecks)[0].includes('? failed'), 'unreadable verifier directly below summary, unknown count');
  const both = compose({ doc: null, verify: null, now: at('2026-11-13T06:00:00Z') }).morning.text;
  ok(lines(both)[1] === 'NIGHT INCOMPLETE; UNREADABLE: history; checks', 'all trouble on one line immediately below summary');
  const windowVerify = { old: vrec(1, 'old', { verdict_at: PREV.composed_at }), future: vrec(2, 'future', { verdict_at: '2026-11-14T07:00:00Z' }), yes: vrec(3, 'in'), oldFail: vrec(4, 'old-fail', { verdict: 'failed', attribution: 'own-regression', verdict_at: '2026-11-11T10:00:00Z' }) };
  const wv = compose({ verify: windowVerify }).morning;
  ok(wv.facts.verified.length === 1 && wv.facts.verified[0].pr === 3 && wv.facts.failed.length === 0, 'final check verdicts use the same open/closed time window');
  ok(wv.facts.checking.length === 0 && !wv.text.includes('still being checked'), 'old final verdict does not become a pending check');
  for (const prior of [real18, { ...real18, text: render(real18.facts).text }]) {
    const next = compose({ now: at('2026-11-19T10:45:00Z'), prevText: JSON.stringify(prior) }).morning;
    ok(next.window_from === real18.composed_at && next.ticks_completed === 1, `next night follows ${prior.text.startsWith('Night of') ? 'old' : 'new'} text using JSON metadata`);
  }
  ok(S.parseMorning(JSON.stringify(real18)).night === '2026-11-18', 'legacy v1 record parses');
  ok(S.parseMorning(JSON.stringify(compose().morning)).schema === S.SUMMARY_SCHEMA, 'new text keeps the same record schema');
  ok(S.parseMorning('not json') === null && S.parseMorning('{"schema":"wrong","night":"2026-11-18"}') === null, 'invalid and wrong-schema records rejected');
  const future = compose({ doc: { events: [ev('merged', '2026-11-14T07:00:00Z', 'future', 9999)], items: { future: { name: 'future' } } } }).morning;
  ok(future.facts.merged.length === 0 && !future.text.includes('future'), 'future-dated event excluded');
  const login = 'actor\n\u001b\u202eghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const actor = compose({ doc: { events: [ev('merged', '2026-11-13T07:00:00Z', 'actor', 9997, { actor: { kind: 'person', login } })], items: { actor: { name: 'p' } } } }).morning;
  ok(actor.facts.merged[0].by_login === S.clean(login, 40) && !/[\p{Cc}\p{Cf}]/u.test(actor.facts.merged[0].by_login), 'actor login still sanitized in stored facts');
}

section('9. delivery copy and write boundaries unchanged');
{
  const m = compose();
  ok(Object.keys(m.delivery).every(k => S.DELIVERY_KEYS.includes(k)) && Object.values(m.delivery).every(v => typeof v === 'string') && m.delivery.morning_text === m.morning.text, 'delivery copy has only morning_* string keys and identical text');
  ok(m.morning.schema === S.SUMMARY_SCHEMA && m.morning.composed_at === new Date(LAST).toISOString() && m.morning.night === '2026-11-13', 'record date and schema unchanged');
  ok(m.morning.bytes === bytes(m.morning.text), 'record byte count matches actual UTF-8 text');
  const rn = readFileSync(join(RES, 'run-night.mjs'), 'utf8');
  const keys = /const DELIVERY_KEYS = Object\.freeze\((\[[^\]]+\])\)/.exec(rn)?.[1];
  ok(keys && JSON.stringify(JSON.parse(keys.replace(/'/g, '"'))) === JSON.stringify(S.DELIVERY_KEYS), 'runner writes exactly the composed delivery keys');
  ok(/\(manager === SUMMARY_MANAGER\) !== \(delivery \|\| Object\.keys\(manifest\.data \|\| \{\}\)\.join\(\) === 'morning'\)/.test(rn), 'field manager only owns morning record or delivery copy');
  ok(/if \(ok && morning\?\.ok\) \{/.test(rn) && rn.indexOf('writeLaneState(morningManifest(') > rn.indexOf('writeLaneState(stateManifest({ mode: MODE, updated: summary.at'), 'summary written only after tick state lands');
  ok(/const DELIVERY = \{ name: 'upgrade-orphan-report', namespace: 'upgrade-agent' \};/.test(rn) && /writeLaneState\(deliveryManifest\(morning\.delivery\), SUMMARY_MANAGER\)/.test(rn), 'same server-side delivery apply target');
  ok(!S.DELIVERY_KEYS.includes('morning_sent_night') && /every\(\(\[k, v\]\) => DELIVERY_KEYS\.includes\(k\) && typeof v === 'string'\)/.test(rn), 'lane never owns the sent stamp');
  ok(!S.DELIVERY_KEYS.includes('morning_first_attempt_night'), 'lane never owns the first-attempt stamp');
  const idx = rn.indexOf('S.composeMorning(');
  ok(idx > rn.indexOf('H.historyPhase(') && idx > rn.indexOf('M.writePrRecords('), 'composition after history and PR records');
  const src = readFileSync(join(RES, 'night-summary.mjs'), 'utf8');
  ok(!/child_process|fetch\(|spawn|runReadOnly|run\(/.test(src.replace(/\/\/.*$/gm, '')), 'renderer starts no process and performs no reads');
}

section('10. original 13 Nov fixture retains coverage');
{
  const m = compose({ now: at(mfx.last_tick), prevText: JSON.stringify({ ...SAME, window_from: mfx.prev_composed_at }), records: mfx.records, verify: verified13, doc: doc13 });
  const t = m.morning.text;
  ok(first(m) === 'Updates 13 Nov (dry-run): 5 in, 0 reverted, 0 failed verification, 2 need you, 2 PR check failures, 0 held, 0 waiting', 'five upgraded names, two check failures and two legacy owner decisions');
  ok(t.includes('- seerr v3.5.2') && t.includes('- traefik 42.4.0'), 'name/version bottom section retained from original fixture');
  ok(m.morning.facts.merged.filter(x => x.by === 'renovate').length === 4 && m.morning.facts.merged.filter(x => x.by === 'shepherd').length === 1, 'actor split retained in facts');
  ok(m.morning.facts.verified.length === 5 && !t.includes('passed'), 'passed verdict list retained in facts only');
  ok(bytes(t) <= 1000 && m.morning.lines_cut === 0, 'whole original sample now fits');
  if (SAMPLE) console.log(`\n----- sample 2026-11-13 (${bytes(t)} bytes) -----\n${t}\n-----`);
}

section('11. Renovate pre-PR dashboard facts and bounded delivery (OP1230)');
const dashboardFixtures = join(ROOT, 'scripts/upgrade-agent/fixtures');
const dashboardBody = readFileSync(join(dashboardFixtures, 'morning-pending-approval.md'), 'utf8');
const haTitle = 'fix(container): update image ghcr.io/home-assistant/home-assistant to v2026.12.2';
const authentikTitle = 'Update ghcr.io/goauthentik/server to 2026.11.0';
const pendingNames = ['home-assistant to v2026.12.2', 'goauthentik/server to 2026.11.0'];
const dashboardClear = dashboardBody.replace(/^## Pending Approval\n[\s\S]+?(?=^## Awaiting Schedule)/m, '');
const haRow = ` - [ ] <!-- approve-branch=renovate/home-assistant -->${haTitle}`;
const dupAndChecked = dashboardBody.replace(haRow, `${haRow}\n${haRow.replace('[ ]', '[x]')}`)
  .replace('[ ] <!-- approve-branch=renovate/authentik', '[x] <!-- approve-branch=renovate/authentik')
  .replace('[ ] <!-- approve-all-pending-prs', '[x] <!-- approve-all-pending-prs');
{
  const names = body => JSON.stringify(S.parsePendingApproval(body));
  const expected = JSON.stringify(pendingNames);
  const spaced = body => body.replace(/(<!-- approve-[^>]+-->)/g, '$1  ');
  ok(names(dashboardBody) === expected, 'no-gap branch and bulk markers yield both pending names from the mixed dashboard');
  ok(names(spaced(dashboardBody)) === expected, 'spaced branch and bulk markers yield the same pending names');
  const tagged = dashboardBody.replace(authentikTitle, 'Update ghcr.io/goauthentik/server:2026.8.5 Docker digest to 0123abc');
  ok(names(tagged) === JSON.stringify([pendingNames[0], 'goauthentik/server:2026.8.5 Docker digest to 0123abc']),
    'a tagged server image retains its identifying namespace');
  ok(names(dupAndChecked.replaceAll('\n', '\r\n')) === expected, 'checked rows remain observations, CRLF works and repeated branch counts once');
  ok(names(dashboardBody.replace(haRow, `### Home automation\n\n${haRow}\n\n### Others`)) === expected,
    'categorized dashboard headings preserve branch membership');
  const linked = dashboardBody.replace(haRow, haRow.replace(haTitle, `[${haTitle}](../pull/123)`));
  ok([linked, spaced(linked)].every(body => names(body) === JSON.stringify([pendingNames[1]])),
    'linked PR rows stay outside the pre-PR count with or without a gap');
  ok(names(dashboardClear) === '[]', 'recognized dashboard without the Pending Approval section has a clear queue');
  const cutAtInnerClose = body => body.slice(0, body.indexOf('</details>') + '</details>'.length);
  ok([dashboardBody, dashboardClear].every(body => S.parsePendingApproval(cutAtInnerClose(body)) === null),
    'an inner closing tag does not mask a truncated inventory, with or without pending rows');
  ok(S.parsePendingApproval(dashboardBody.replace(haRow, ' - [ ] broken row')) === null
    && S.parsePendingApproval(dashboardBody.replace(haRow, haRow.replace('renovate/', 'other/'))) === null
    && S.parsePendingApproval(dashboardBody.replace(haRow, haRow.replace(haTitle, ''))) === null
    && S.parsePendingApproval(dashboardBody.replace(/-->🔐[^\n]+/, '-->')) === null
    && S.parsePendingApproval(dashboardBody.replace('## Pending Approval', '### Pending Approval')) === null
    && S.parsePendingApproval(dashboardBody.slice(0, dashboardBody.indexOf('## Awaiting Schedule'))) === null
    && S.parsePendingApproval(dashboardClear.replace('</details>', '').replace('</details>', '')) === null
    && S.parsePendingApproval('## Detected Dependencies\n\nunrecognized') === null,
  'malformed rows, headings, and truncated or unrecognized dashboards stay unknown');
  ok(S.parsePendingApproval(dashboardBody.replace(haRow, haRow + ' ' + 'x'.repeat(65536))) === null, 'oversize dashboard stays unknown');
  const multibyteDashboard = dashboardBody.replace('example v2.3.3', '火'.repeat(30_000));
  ok(bytes(multibyteDashboard) > 64 * 1024 && names(multibyteDashboard) === expected,
    'multibyte inventory within GitHub’s body length limit still yields the pending rows');
  const status = S.parsePendingApproval(dashboardBody.replace(authentikTitle, `${authentikTitle}\u202e ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`));
  ok(status?.[1].includes('[redacted]') && !/[\p{Cc}\p{Cf}]/u.test(status[1]) && !status[1].includes('ghp_'), 'pending labels use the existing outside-text sanitation');

  const records = Array.from({ length: 70 }, (_, i) => ({ pr: 6000 + i, lane: 'BLOCKED', class: 'check-failing', package: `package-${i}` }));
  const verify = { failed: { ...vrec(5000, 'critical-app'), verdict: 'failed', attribution: 'own-regression' } };
  const doc = { events: [ev('revert-merged', '2026-11-13T10:35:00Z', 'reverted', 5001)], items: { reverted: { name: 'reverted-app' } } };
  const crowded = compose({ now: LAST - 15e3, pendingApproval: [...pendingNames, ...records.map(r => r.package)], records, verify, doc });
  const text = crowded.delivery.morning_text;
  ok(crowded.morning.lines_cut > 0 && bytes(text) <= 1000 && first(crowded).includes(`72 pre-PR pending (${pendingNames.join(', ')})`),
    'crowded phone text keeps the full pending count and recognizable names');
  ok(text.includes('NIGHT INCOMPLETE') && text.includes('FAILED:\n- #5000 critical-app') && text.includes('REVERTED:\n- #5001 reverted-app'),
    'crowded phone text keeps coverage, verification failure and revert');
  ok(crowded.morning.facts.renovate_pending_approval.names.length === 72 && !text.includes('package-69'),
    'all pending labels remain in facts even when the report is cut');
  const tight = compose({ now: LAST - 15e3, pendingApproval: pendingNames, records,
    rules: { ...rules, night: { ...rules.night, summary: { ...rules.night.summary, max_bytes: 200 } } } });
  ok(tight.morning.bytes <= 200 && first(tight).includes('2 pre-PR pending') && tight.morning.text.includes('NIGHT INCOMPLETE'),
    'minimum byte cap preserves the pending count and incomplete warning');
  const unicode = compose({ pendingApproval: ['火'.repeat(40)] });
  ok(unicode.morning.bytes <= 1000 && unicode.morning.text.includes('火') && !unicode.morning.text.includes('�'),
    'UTF-8 preview preserves complete characters');
}

section('11b. Pending Approval and Awaiting Schedule on the issue of 2026-12-29 01:47Z (OP595)');
const liveBody = readFileSync(join(dashboardFixtures, 'renovate-dashboard-20261229.md'), 'utf8'); // only the inventory is shortened
{
  const pending = ['code-server to v4.151.0', 'goauthentik/server to v2026.11.1', 'authentik to 2026.11.1', 'ha-mcp to v10'];
  const awaiting = ['audio-authoring to 62ceb07', 'mkdocs-material to 9.8.3', 'esphome to v2026.12.3', 'k8s-sidecar to v2.20.1',
    'actions-runner to v0.1.4', 'maintainerr to v3.36.0', 'zwave-js-ui to v11.29.0'];
  const same = (got, want) => JSON.stringify(got) === JSON.stringify(want);
  const cut = (title, body = liveBody) => body.replace(new RegExp(`^## ${title}\\n[\\s\\S]+?(?=^## )`, 'm'), '');
  ok(same(S.parsePendingApproval(liveBody), pending) && same(S.parseAwaitingSchedule(liveBody), awaiting), 'the live issue has 4 and 7, counted by hand, without the two "create all" lines');
  for (const [parse, other, title, box, bulk, want] of [
    [S.parsePendingApproval, S.parseAwaitingSchedule, 'Pending Approval', 'approve', 'approve-all-pending-prs', pending],
    [S.parseAwaitingSchedule, S.parsePendingApproval, 'Awaiting Schedule', 'unschedule', 'create-all-awaiting-schedule-prs', awaiting],
  ]) {
    const empty = cut(title), at = liveBody.indexOf(`<!-- ${box}-branch=`), row = liveBody.slice(liveBody.lastIndexOf('\n', at) + 1, liveBody.indexOf('\n', at) + 1);
    ok(same(parse(empty), []) && same(other(empty), other(liveBody)), `${title}: the section left out and the rest unchanged is zero; the other count stays`);
    ok(same(parse(liveBody.replace(row, '')), want.slice(1)), `${title}: one row less is one less`);
    ok(same(parse(liveBody.replace(row, row.replace(/-->.*/, '-->[title](../pull/5)'))), want.slice(1)), `${title}: a row with a pull request is open already and does not count`);
    // whatever is not as Renovate writes it: unknown, and never zero
    const heading = `## ${title}\n`, marks = body => body.replaceAll(`<!-- ${box}-branch=`, '<!-- later-branch=').replace(`<!-- ${bulk} -->`, '<!-- later-all -->');
    const changed = {
      'renamed heading': liveBody.replace(heading, '## Not yet\n'),
      'renamed heading and rows': marks(liveBody.replace(heading, '## Not yet\n')),
      'renamed heading and no checkbox rows': liveBody.replace(heading, '## Not yet\n').replace(new RegExp(`- \\[ \\] <!-- (?:${box}-branch=\\S+|${bulk}) -->`, 'g'), '-'),
      'heading of another level': liveBody.replace(heading, `### ${title}\n`),
      'heading in other case': liveBody.replace(heading, `## ${title.toLowerCase()}\n`),
      'bold text for a heading': liveBody.replace(heading, `**${title}**\n`),
      'bold text for a heading and renamed rows': marks(liveBody.replace(heading, `**${title}**\n`)),
      'missing heading': liveBody.replace(heading, ''),
      'heading twice': liveBody.replace('## Open\n', `${heading}\n${row}\n## Open\n`),
      'heading again, without rows': liveBody.replace('## Open\n', `${heading}\n## Open\n`),
      'a row in another section': liveBody.replace('## Open\n', `## Open\n\n${row}`),
      'renamed rows': marks(liveBody),
      'a row without its marker': liveBody.replace(row, row.replace(/<!--.*?-->/, '')),
      'a row without a title': liveBody.replace(row, row.replace(/-->.*/, '-->')),
      'other text before the rows': liveBody.replace(new RegExp(`(${heading}\n)The following`), '$1These'),
      'an empty section': liveBody.replace(new RegExp(`(${heading})[\\s\\S]+?(?=^## )`, 'm'), '$1\n'),
      'a new section, and this one gone': empty.replace('## Open\n', '## Snoozed\n\n## Open\n'),
      'a new kind of row, and this section gone': empty.replace('## Open\n', '## Open\n\n - [ ] <!-- snooze-branch=renovate/x -->x\n'),
      'no inventory': liveBody.slice(0, liveBody.indexOf('## Detected Dependencies')),
      'cut off before the section': liveBody.slice(0, liveBody.indexOf(heading)),
      'cut off in the inventory': empty.slice(0, empty.lastIndexOf('</blockquote>')),
      'no text': '', 'no body': null,
    };
    const wrong = Object.entries(changed).filter(([, body]) => body === liveBody || parse(body) !== null).map(([name]) => name);
    ok(!wrong.length, `${title}: ${Object.keys(changed).length} changed layouts are unknown`, wrong.join('; '));
    ok(same(parse(liveBody.replace('## Open\n', '## Snoozed\n\n## Open\n')), want), `${title}: a new section elsewhere does not matter while this one is there`);
    // Renovate's other sections, all of them, as its source writes them
    const full = empty.replace('## Open\n', `${['Config Migration Needed (Blocked)', 'Deprecations / Replacements', 'Abandoned Dependencies', 'Group Size Not Met', 'Rate-Limited', 'Errored', 'PR Creation Approval Required',
      'Pending Status Checks', 'Pending Branch Automerge', 'Other Branches', 'PR Closed (Blocked)'].map(t => `## ${t}\n\n`).join('')}${['approveGroup', 'approvePr', 'other', 'recreate', 'retry', 'unlimit', 'unpend']
      .map(b => ` - [ ] <!-- ${b}-branch=renovate/x -->x\n`).join('')} - [ ] <!-- create-all-rate-limited-prs -->x\n\n## Vulnerabilities\n\n- [CVE-1](https://osv.dev/vulnerability/CVE-1)\n\n## Open\n`);
    ok(same(parse(full), []), `${title}: every section Renovate can write is known, so a missing one is still zero`);
  }

  // OP1631: the warning of 2026-12-31 (paths shortened), which Renovate puts after the last of its waiting lists
  const warning = '\n---\n\n> [!WARNING]\n> Renovate failed to look up the following dependencies: `Could not determine new digest for update (docker package ghcr.io/thaynes43/haynes-studio-segmentation)`, `Could not determine new digest for update (docker package ghcr.io/thaynes43/haynes-studio-matting)`.\n> \n> Files affected: `kubernetes/main/apps/ai/a.yaml`, `kubernetes/main/apps/ai/b.yaml`\n\n---\n\n\n';
  for (const [parse, title, body, want] of [[S.parseAwaitingSchedule, 'Awaiting Schedule', liveBody, awaiting], [S.parsePendingApproval, 'Pending Approval', cut('Awaiting Schedule'), pending]]) {
    const put = text => body.replace(new RegExp(`^## ${title}\\n[\\s\\S]+?(?=^## )`, 'm'), section => section + text), row = ' - [ ] <!-- other-branch=renovate/x -->x\n';
    const both = put(warning);
    ok(same(parse(both), want) && same(S.parsePendingApproval(both), pending) && same(S.parseAwaitingSchedule(both), title === 'Awaiting Schedule' ? awaiting : []), `OP1631: ${title} ends at Renovate's lookup warning`);
    ok(same(parse(put(warning).replaceAll('\n', '\r\n')), want), `OP1631: ... also with other line ends (${title})`);
    const strange = { 'a row after it': put(warning + row), 'a broken row before it': put(`\n - [ ] broken\n${warning}`), 'text between its rules': put(warning.replace('\n\n---\n\n\n', '\n\nmore\n\n---\n\n\n')), 'another warning': put(warning.replace('Renovate failed to look up', 'Something else')), 'another kind of note': put(warning.replace('WARNING', 'NOTE')),
      'no rule before it': put(warning.replace('\n---\n\n>', '\n>')), 'no rule after it': put(warning.replace(/---\n\n\n$/, '')), 'a rule alone': put('\n---\n\n'), 'the warning twice': put(warning + warning) };
    const known = Object.entries(strange).filter(([, b]) => parse(b) !== null).map(([name]) => name);
    ok(!known.length, `OP1631: ${title}: ${Object.keys(strange).length} other rows are unknown as before`, known.join('; '));
  }
  const told = compose({ pendingApproval: S.parsePendingApproval(cut('Awaiting Schedule').replace(/^## Pending Approval\n[\s\S]+?(?=^## )/m, section => section + warning)) });
  ok(/, 4 pre-PR pending \(code-server to v4\.151\.0, goauthentik\/server to v2026\.11\.1\)$/.test(first(told)), 'OP1631: with that warning the message names the number that waits', first(told));

  const now = compose({ pendingApproval: pending, awaitingSchedule: awaiting, dashboardAt: '2026-12-29T01:47:15Z' });
  ok(same(now.morning.facts.renovate_awaiting_schedule, { count: 7, names: awaiting }) && now.morning.facts.renovate_pending_approval.count === 4
    && now.morning.facts.renovate_issue_updated_at === '2026-12-29T01:47:15.000Z', 'both counts, the names and the age of the issue are facts');
  const unknown = compose({ pendingApproval: pending, awaitingSchedule: null, dashboardAt: null });
  ok(same(unknown.morning.facts.renovate_awaiting_schedule, { count: null, names: [] }) && unknown.morning.facts.renovate_issue_updated_at === null
    && compose({ dashboardAt: 'yesterday' }).morning.facts.renovate_issue_updated_at === null, 'unknown is null, for a count and for the age');
  const before = compose({ pendingApproval: pending });
  ok([now, unknown].every(m => m.morning.text === before.morning.text && same(m.delivery, before.delivery)) && !('renovate_awaiting_schedule' in before.morning.facts),
    'the message to the phone does not change');
  const dirty = compose({ awaitingSchedule: S.parseAwaitingSchedule(liveBody.replace('mkdocs-material to 9.8.3', `${'x'.repeat(60)}\u202e ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789`)) }).morning.facts.renovate_awaiting_schedule;
  ok(dirty.count === 7 && dirty.names[1].length === 40 && !/ghp_|\p{Cf}/u.test(dirty.names[1]), 'the names are cleaned and cut like the others');
}

section('12. real morning tick, isolated runner and dashboard (OP1230)');
{
  const dir = mkdtempSync(join(tmpdir(), 'lane-summary-'));
  try {
    const fixture = readFileSync(join(dashboardFixtures, 'morning-dashboard-runner.cjs'), 'utf8');
    for (const cmd of ['gh', 'kubectl']) writeFileSync(join(dir, cmd), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
    const callsPath = join(dir, 'calls.jsonl');
    const worldPath = join(dir, 'world.json');
    const noNetwork = join(dir, 'no-network.mjs');
    writeFileSync(noNetwork, 'globalThis.fetch = () => process.exit(98);\n');
    const env = {
      PATH: dir, HOME: dir, GH_TOKEN_FILE: join(dir, 'no-token'), GH_TOKEN_PERMISSIONS_FILE: join(dir, 'no-permissions'),
      SUMMARY_TEST_WORLD: worldPath, SUMMARY_TEST_CALLS: callsPath, FAKE_NOW: '2026-12-15T10:45:00.000Z',
      UPGRADE_NIGHT_MODE: 'dryrun', UPGRADE_NIGHT_LIVE_CLASSES: '',
    };
    const issue = { number: 1, state: 'open', title: 'Renovate Dashboard 🤖', user: { login: 'renovate[bot]', type: 'Bot', id: 29139614 }, updated_at: '2026-12-15T09:12:40Z', body: dupAndChecked };
    const isDashboard = x => x.cmd === 'gh' && x.argv[1] === `repos/${REPO}/issues/1`;
    const tick = (dashboard, prior = null) => {
      writeFileSync(worldPath, JSON.stringify({ dashboard, prior }));
      writeFileSync(callsPath, '');
      const child = spawnSync(process.execPath, ['--import', noNetwork, '--import', join(ROOT, 'scripts/upgrade-agent/test-fake-clock.mjs'),
        join(RES, 'run-night.mjs'), '--write-state'], { env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
      const calls = readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      const writes = calls.filter(x => x.manifest);
      const data = key => writes.find(x => Object.hasOwn(x.manifest.data || {}, key))?.manifest.data[key];
      return { child, calls, morning: JSON.parse(data('morning') || 'null'), delivery: data('morning_text'),
        records: JSON.parse(data('records') || 'null'), state: JSON.parse(data('summary') || 'null'),
        work: calls.filter(x => !isDashboard(x)).map(x => [x.cmd, x.argv]) };
    };
    const pending = tick(issue);
    const clear = tick({ ...issue, body: dashboardClear }, pending.morning);
    const unknowns = [
      tick(null, pending.morning),
      tick({ ...issue, user: { ...issue.user, id: 42 } }, pending.morning),
      tick({ ...issue, user: { ...issue.user, type: 'User' } }),
      tick({ ...issue, user: { ...issue.user, login: 'other[bot]' } }),
      tick({ ...issue, state: 'closed' }),
      tick({ ...issue, title: 'Other issue' }),
      tick({ ...issue, body: 'incomplete dashboard response' }, pending.morning),
      tick('malformed JSON: dashboard response diagnostic fixture'),
    ];
    const all = [pending, clear, ...unknowns];
    ok(all.every(r => r.child.status === 0 && r.morning && r.delivery === r.morning.text), 'all fake ticks write the same text to both existing summary copies',
      all.map(r => `exit ${r.child.status}, morning ${!!r.morning}, delivery ${!!r.delivery}`).join('; '));
    ok(all.every(r => {
      const reads = r.calls.filter(isDashboard);
      return reads.length === 1 && JSON.stringify(reads[0].argv) === JSON.stringify(['api', `repos/${REPO}/issues/1`]);
    }), 'exactly one default GET of issue #1 per summary, with no retry or pagination');
    ok(all.every(r => r.calls.filter(x => x.cmd === 'gh').every(x => L.isReadOnlyCommand(x.cmd, x.argv)) && r.state?.github_writes === 0),
      'every GitHub command is read-only and the tick reports zero GitHub writes');
    ok(pending.records?.length === 0 && pending.state?.would_merge === null && pending.morning?.facts.waits.owner.length === 0
      && pending.morning?.facts.claims.length === 0 && pending.delivery?.includes(`2 pre-PR pending (${pendingNames[0]}`),
    'HA 2026.12.2 reaches the existing delivery with no PR, candidate, owner decision or claim');
    ok(JSON.stringify(pending.morning?.facts.renovate_pending_approval) === JSON.stringify({ count: 2, names: pendingNames }),
      'stored dashboard facts contain only the count and names');
    const waits = r => [r.morning?.facts.renovate_awaiting_schedule, r.morning?.facts.renovate_issue_updated_at];
    ok(JSON.stringify(waits(pending)) === JSON.stringify([{ count: 1, names: ['Scheduled package to v2'] }, '2026-12-15T09:12:40.000Z']), 'OP595: the same read gives Awaiting Schedule and the age of the issue');
    ok(unknowns.every(r => r.morning?.facts.renovate_awaiting_schedule?.count === null) && unknowns.filter(r => waits(r)[1] === null).length === 7
      && waits(unknowns[6])[1] === '2026-12-15T09:12:40.000Z', 'OP595: an unreadable or foreign issue gives no count and no age; a real one in another layout has its age only');
    ok(clear.delivery?.includes('0 pre-PR pending') && !clear.delivery?.includes('home-assistant') && clear.morning?.facts.renovate_pending_approval?.count === 0,
      'a recognized clear queue replaces the earlier tick’s pending snapshot');
    ok(unknowns.every(r => r.delivery?.includes('pre-PR queue unknown') && !r.delivery.includes('0 pre-PR pending')
      && !r.delivery.includes('home-assistant') && r.morning?.facts.renovate_pending_approval?.count === null),
    'denied, wrong-source, closed, and malformed results render unknown and clear stale names');
    ok(all.every(r => !/dashboard response diagnostic fixture|Synthetic dashboard marker|home-assistant|approve-branch/.test(r.child.stdout + r.child.stderr)),
      'dashboard content and raw read errors stay out of the tick logs');
    ok(all.every(r => JSON.stringify(r.work) === JSON.stringify(pending.work)
      && JSON.stringify(r.state?.retry) === JSON.stringify(pending.state?.retry)
      && JSON.stringify(r.state?.claims) === JSON.stringify(pending.state?.claims)),
    'dashboard variants leave other calls, retry and claims identical');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
section('OP1544. the pilot shadow in the morning facts (dry-run)');
{
  const H1 = '1'.repeat(40), H2 = '2'.repeat(40);
  const a = compose({ pilotShadow: { prs: [{ pr: 5449, head: H1, qualifies: true, first_blocker: null }, { pr: 5326, head: H2, qualifies: false, first_blocker: 'the pinned change does not name one private leaf HelmRelease path' }], error: null } });
  const f = a.morning.facts.pilot_shadow;
  ok(Array.isArray(f) && f.length === 2 && f.find(x => x.pr === 5449)?.qualifies === true && f.find(x => x.pr === 5449).qualified_at === new Date(LAST).toISOString() && f.find(x => x.pr === 5449).qualified_head === H1 &&
    f.find(x => x.pr === 5326)?.first_blocker === 'the pinned change does not name one private leaf HelmRelease path' && f.find(x => x.pr === 5326).qualified_at === null && !('pilot_shadow_error' in a.morning.facts),
  'each lane-A PR has the shadow\'s answer; a qualifying one carries when and at which head', JSON.stringify(f));
  const plain = compose();
  ok(a.morning.text === plain.morning.text && !('pilot_shadow' in plain.morning.facts) && JSON.stringify(a.delivery) === JSON.stringify(plain.delivery), 'the shadow changes the facts only: the text and the delivery copy are the same; no shadow given, no key');
  const later = LAST + 15 * 60e3;
  const b = S.composeMorning({ now: later, mode: 'dryrun', rules, prevText: JSON.stringify(a.morning), records: [], verify: {}, doc: { events: [], items: {} }, historyNote: { needs_person: false, line: 'ok' }, claims: [],
    pilotShadow: { prs: [{ pr: 5449, head: H2, qualifies: false, first_blocker: 'settle gate: F2 the target has not applied the source revision' }, { pr: 5530, head: H1, qualifies: false, first_blocker: 'x' }], error: null } });
  const g = b.morning.facts.pilot_shadow, u = g.find(x => x.pr === 5449);
  ok(u?.qualifies === false && u.qualified_at === new Date(LAST).toISOString() && u.qualified_head === H1 && u.head === H2 && u.ticks === 2 && g.find(x => x.pr === 5326)?.ticks === 1 && g.length === 3,
    'a later tick of the same night keeps when a PR last qualified, adds new PRs and keeps PRs that left', JSON.stringify(g));
  ok(g[0].at === new Date(later).toISOString() && g.at(-1).pr === 5326, 'the most recently seen come first');
  // OP1558: the PRs take turns for the runtime check, so a tick that did not get to one keeps its last answer
  const turn = (prev, at, prs) => S.composeMorning({ now: at, mode: 'dryrun', rules, prevText: JSON.stringify(prev.morning), records: [], verify: {}, doc: { events: [], items: {} }, historyNote: { needs_person: false, line: 'ok' }, claims: [], pilotShadow: { prs, error: null } });
  const wait = 'not checked: at most 5 PRs get the runtime check per tick';
  const c = turn(b, later + 15 * 60e3, [{ pr: 5449, head: H2, qualifies: false, first_blocker: wait }, { pr: 5530, head: H2, qualifies: false, first_blocker: wait }, { pr: 5600, head: H1, qualifies: false, first_blocker: wait }]);
  const [kept, moved, fresh] = [5449, 5530, 5600].map(pr => c.morning.facts.pilot_shadow.find(x => x.pr === pr));
  ok(kept.first_blocker === 'settle gate: F2 the target has not applied the source revision' && kept.at === new Date(later).toISOString() && kept.ticks === 3 && kept.qualified_head === H1,
    'OP1558: a tick that did not check a PR keeps its last real answer for the same head, with the time of that answer', JSON.stringify(kept));
  ok(moved.first_blocker === wait && moved.head === H2 && fresh.first_blocker === wait, 'OP1558: but not for another head, and a PR without an answer reads as not checked', JSON.stringify([moved, fresh]));
  const d = turn(c, later + 30 * 60e3, [{ pr: 5600, head: H1, qualifies: true, first_blocker: null }]).morning.facts.pilot_shadow.find(x => x.pr === 5600);
  ok(d.qualifies === true && d.first_blocker === null && d.ticks === 2, 'OP1558: the next real answer replaces it', JSON.stringify(d));
  const jwt = compose({ pilotShadow: { prs: [{ pr: 5601, head: H1, qualifies: false, first_blocker: `x ghs_1234567_eyJ${'FAKE'.repeat(8)}.eyJ${'FAKE_'.repeat(8)}.${'FAKE-'.repeat(8)} y` }], error: null } }).morning.facts.pilot_shadow[0];
  ok(jwt.first_blocker === 'x [redacted] y', 'OP1558: the summary\'s cleaner removes a GitHub App token of the 2026 shape', jwt.first_blocker);
  const next = S.composeMorning({ now: LAST + 24 * 3600e3, mode: 'dryrun', rules, prevText: JSON.stringify(b.morning), records: [], verify: {}, doc: { events: [], items: {} }, historyNote: { needs_person: false, line: 'ok' }, claims: [],
    pilotShadow: { prs: [], error: null } });
  ok(next.morning.facts.night !== b.morning.facts.night && JSON.stringify(next.morning.facts.pilot_shadow) === '[]', 'a new night starts empty');
  const err = compose({ pilotShadow: { prs: null, error: 'the pilot shadow did not finish: boom' } });
  ok(JSON.stringify(err.morning.facts.pilot_shadow) === '[]' && err.morning.facts.pilot_shadow_error === 'the pilot shadow did not finish: boom' && err.ok, 'a shadow that did not finish is recorded, and the summary is still composed', JSON.stringify(err.morning.facts.pilot_shadow_error));
  const flood = compose({ pilotShadow: { prs: Array.from({ length: 90 }, (_, i) => ({ pr: 6000 + i, head: 'zz', qualifies: false, first_blocker: `ghs_${'a'.repeat(30)}\u202e ${'w'.repeat(900)}` })), error: null } });
  const ff = flood.morning.facts.pilot_shadow;
  ok(ff.length === S.SHADOW_FACTS_MAX && ff.every(x => x.head === null && [...x.first_blocker].length <= 2 * rules.night.summary.max_reason_chars && !/ghs_|\u202e/.test(x.first_blocker)) && Buffer.byteLength(JSON.stringify(ff)) < 16 * 1024,
    'at most 40 entries, each blocker cleaned and cut, a malformed head dropped: under 16 KiB', String(Buffer.byteLength(JSON.stringify(ff))));
  ok(compose({ pilotShadow: { prs: [{ pr: -1 }, { pr: 'x' }, null], error: null } }).morning.facts.pilot_shadow.length === 0, 'entries without a PR number are dropped');
  const rn = readFileSync(join(RES, 'run-night.mjs'), 'utf8');
  ok(/\.\.\.\(MODE === 'dryrun' \? \{ pilotShadow: \{ prs: summary\.pilot_shadow, error: summary\.pilot_shadow_lane\?\.error \?\? null \} \} : \{\}\)/.test(rn), 'the tick passes the shadow to the morning summary in dry-run only');
}

console.log(`\n${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
