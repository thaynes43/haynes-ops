// OP602: file is a standing preview action. Only an observed order spends an attempt.
const MAX_ATTEMPTS = 1;
const RECHECK_MS = 15 * 60e3;
const TTL_MS = 7 * 86400e3;
const HEAD = /^[0-9a-f]{40}$/;
const KEY = /^wo-([1-9]\d*)(?:-([0-9a-f]{40}))?$/;
const ACTIVE = new Set(['pending', 'claimed']);
const TERMINAL = new Set(['done', 'failed', 'escalated']);
const RETRY_SPENT = new Set(['budget-used', 'failed-again', 'no-new-head']);
const DAYTIME_CLASSES = new Set(['merger-own-path', 'workflow-file', 'renovate-config']);
const AGENT_CLASSES = new Set(['non-renovate-commit', 'draft', 'package-unknown', 'rule-agent',
  'rule-unsatisfied', 'rule-not-evaluated', 'vet-declined', 'no-pr-validation']);
const OWNER_CLASSES = new Set(['major', 'prerelease', 'hold', 'rule-owner', 'vet-hold']);
const EASTERN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric',
  day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

const iso = ms => new Date(ms).toISOString();
const brief = s => String(s ?? '').replace(/\s+/g, ' ').slice(0, 300);
const keyFor = (pr, head) => `wo-${pr}-${head}`;
const closed = r => ['closed', 'merged'].includes(String(r.state).toLowerCase());

function easternAsUtc(ms) {
  const p = Object.fromEntries(EASTERN.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

// 07:00–22:00 local time. Recompute the offset at opening, which can cross a DST change.
function nextDaytime(now) {
  const local = new Date(easternAsUtc(now));
  const hour = local.getUTCHours();
  if (hour >= 7 && hour < 22) return null;
  const opens = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + Number(hour >= 22), 7);
  const guess = Math.floor(now / 1000) * 1000 + opens - local.getTime();
  return iso(guess + opens - easternAsUtc(guess));
}

function orderClass({ lane, class: cls }) {
  if (lane === 'BLOCKED' && ['check-failing', 'check-failing-after-retry'].includes(cls)) return 'fix-check';
  if ((lane === 'LANE-B-AGENT' && AGENT_CLASSES.has(cls)) || (lane === 'EXCLUDED' && DAYTIME_CLASSES.has(cls))) return 'agent-session';
  if (lane === 'LANE-B-OWNER' && cls === 'v1-restart') return 'v1-window';
  if (lane === 'LANE-B-OWNER' && OWNER_CLASSES.has(cls)) return 'owner-window';
  return null;
}

function readOrders(data) {
  const byPr = new Map();
  for (const key of Object.keys(data ?? {}).sort()) {
    const m = KEY.exec(key);
    let order;
    try { order = JSON.parse(data[key]); } catch { /* Unreadable status fences a PR identified by the key. */ }
    const keyPr = Number(m?.[1]);
    const payloadPr = Number(order?.pr);
    const status = order?.status;
    for (const pr of new Set([keyPr, payloadPr])) {
      if (!Number.isSafeInteger(pr) || pr < 1) continue;
      const list = byPr.get(pr) ?? [];
      // Only the PR named in the key owns its exact-head history.
      list.push({ key, head: pr === keyPr ? m[2] ?? null : null, status, updated: order?.updated,
        known: ACTIVE.has(status) || TERMINAL.has(status) });
      byPr.set(pr, list);
    }
  }
  return byPr;
}

// The filing step must append the receipt to upgrade-ledger in the same pass as the order,
// receipt first, then replace using the resourceVersion from the same read and re-plan on conflict.
export function fenceOrder(entry, orderData, receipts) {
  if (!(receipts instanceof Set) && !Array.isArray(receipts)) return { skip: 'receipts unreadable' };
  for (const receipt of receipts) {
    if (typeof receipt !== 'string') return { skip: 'receipts unreadable' };
  }
  if (entry.action !== 'file') return { skip: 'action is not file' };
  const { pr, head, order_key: key, order_class: kind, reason } = entry;
  if (!Number.isSafeInteger(pr) || pr < 1 || !HEAD.test(head ?? '') || key !== keyFor(pr, head)) return { skip: 'invalid order key' };
  if (!orderData || typeof orderData !== 'object' || Array.isArray(orderData)) return { skip: 'unreadable order store' };
  if (Object.hasOwn(orderData, key)) return { skip: 'order key already exists' };
  if (receipts instanceof Set ? receipts.has(key) : receipts.includes(key)) return { skip: 'order key already receipted' };
  const occupied = readOrders(orderData).get(pr)?.find(o => !TERMINAL.has(o.status));
  if (occupied) return { skip: `order ${occupied.key} is ${occupied.status ?? 'unreadable'}` };
  const value = JSON.stringify({ pr: String(pr), head, class: kind, reason, status: 'pending' });
  return { write: { key, value } };
}

function decide(r, entry, { ordersReadable, orders, priorActive, previous, now, daytime }) {
  const result = (action, reason, not_before = null) => ({ ...entry, action, reason: brief(reason), not_before });
  const track = reason => result('track', reason);
  const defer = (reason, at) => result('defer', reason, at ?? (
    previous?.action === 'defer' && previous.reason === brief(reason) && Date.parse(previous.not_before) > now
      ? previous.not_before : iso(now + RECHECK_MS)));
  const { lane, class: cls, order_class: kind } = entry;
  const findings = r.findings ?? [];
  const finding = (lane, cls) => findings.find(f => f.startsWith(`${lane}/${cls}: `));
  const detail = f => f?.slice(f.indexOf(': ') + 2);

  if (closed(r)) return result('expire', `PR is ${String(r.state).toLowerCase()}`);
  if (Date.parse(entry.expires_at) <= now) return result('expire', 'preview expired');
  const checks = r.checks;
  if (checks?.pending?.length) return defer(`checks pending: ${checks.pending.join(', ')}`);
  if (checks?.missing?.length || cls === 'checks-incomplete') return defer(`checks missing: ${checks?.missing?.join(', ') || 'expected check results'}`);
  if (checks?.stale?.length) return defer(`stale checks: ${checks.stale.join(', ')}`);
  if (lane === 'EXCLUDED') {
    if (cls === 'v2-coordinator' || finding(lane, 'v2-coordinator')) return track('owned by the dev-env v2 coordinator');
    if (cls === 'shepherd-ramp' || finding(lane, 'shepherd-ramp')) return track('owned by the shepherd (ramp)');
    if (cls === 'not-renovate') return track(`unsupported: ${r.reason ?? 'PR is outside the Renovate queue'}`);
  }
  const vetHold = finding('LANE-B-OWNER', 'vet-hold');
  const hold = finding('LANE-B-OWNER', 'hold') ?? vetHold;
  if (hold || (lane === 'LANE-B-OWNER' && ['hold', 'vet-hold'].includes(cls))) {
    const source = (hold && hold === vetHold) || cls === 'vet-hold' ? 'vet' : '.renovate/holds.json5';
    return track(`Tom, by approval. Hold (${source}): ${detail(hold) ?? r.reason ?? cls}`);
  }
  const ownerFinding = findings.find(f => /^LANE-B-OWNER\/(major|prerelease|rule-owner|v1-restart): /.test(f));
  if (['owner-window', 'v1-window'].includes(kind) || ownerFinding) {
    return track(`Tom, by approval: ${detail(ownerFinding) ?? r.reason ?? cls}`);
  }
  if (!HEAD.test(r.head ?? '')) return defer('unreadable: current PR head');
  if (r.files?.includes('<file list truncated>')) return defer('unreadable: complete changed-file list');
  const incomplete = finding('BLOCKED', 'facts-incomplete');
  if (cls === 'package-unknown') return defer('unreadable: Renovate package table');
  if (cls === 'facts-incomplete' || incomplete) return defer(`unreadable: PR facts${incomplete ? ` (${detail(incomplete)})` : ''}`);
  if (!kind) return track('unknown class');

  if (!ordersReadable) return defer('unreadable: upgrade-work-orders snapshot');
  const occupied = orders.find(o => !TERMINAL.has(o.status));
  if (occupied) return defer(occupied.known ? `work order ${occupied.key} is ${occupied.status}` : `unreadable: work order ${occupied.key}`);
  if (priorActive) return defer(`plan entry ${priorActive.order_key} is ${priorActive.status}`);
  if (entry.attempts >= MAX_ATTEMPTS) return track(`gave up after ${MAX_ATTEMPTS} attempts`);

  if (!['pending', 'missing', 'failing'].every(k => Array.isArray(checks?.[k]))) return defer('unreadable: expected checks on the PR head');
  if (r.cluster_effect_wait) return defer(`waiting for pin: ${r.cluster_effect_wait.waits_for ?? 'Renovate image digest'}`);
  if (kind === 'fix-check') {
    if (!checks.failing.length) return defer('unreadable: completed failing check on the PR head');
    if (!r.retry?.state || r.retry.state === 'unreadable') return defer('unreadable: Renovate retry state');
    const retried = r.retry.history?.some(e => e.head === r.head && e.status === 'ticked' && e.outcome);
    if (!RETRY_SPENT.has(r.retry.state) && !(r.retry.state === 'not-eligible' && retried)) {
      return defer(`waiting for Renovate retry: ${r.retry.why ?? r.retry.state}`);
    }
  }
  if (lane === 'EXCLUDED' && daytime) return defer('daytime upgrade agent: waiting for 07:00–22:00 America/New_York', daytime);
  const file = result('file', lane === 'EXCLUDED' ? `daytime upgrade agent: ${r.reason ?? cls}` : r.reason ?? cls);
  return entry.planned_at == null ? { ...file, planned_at: iso(now), intent: 'new' } : file;
}

function entryFor({ pr, head, lane = null, cls = null, kind = null, prior, order, obsolete, supersedes = null, now }) {
  let expiresAt = prior?.expires_at ?? iso(now + TTL_MS);
  if (obsolete && (order?.status === 'done' || order?.status === 'failed')) {
    const expires = Date.parse(order.updated) + TTL_MS;
    // The order's timestamp bounds its retirement even when the preview was lost.
    if (!(expires > now)) return null;
    expiresAt = iso(expires);
  }
  const first_seen = prior?.first_seen ?? iso(now);
  const planned_at = prior?.planned_at ?? null;
  return {
    pr, head, lane, class: cls, order_class: kind, action: null,
    order_key: head ? keyFor(pr, head) : null, reason: null, first_seen, planned_at,
    intent: planned_at == null ? null : 'standing',
    // Preserve an observed attempt if its order has been pruned from the store.
    attempts: Math.max(prior?.attempts ?? 0, Number(order?.known ?? false)),
    not_before: null, expires_at: expiresAt,
    supersedes: prior ? prior.supersedes : supersedes,
    ...(ACTIVE.has(prior?.status) && !TERMINAL.has(order?.status) ? { status: prior.status } : {}),
  };
}

function tableFor(entries) {
  const rows = ['PR      HEAD      ACTION  ORDER CLASS    REASON'];
  for (const e of entries.slice(0, 60)) {
    rows.push([`#${e.pr}`.padEnd(6), (e.head?.slice(0, 8) ?? '?').padEnd(8),
      e.action.padEnd(6), (e.order_class ?? '-').padEnd(13), e.reason.slice(0, 120)].join('  '));
  }
  if (entries.length > 60) rows.push(`${entries.length - 60} more in entries`);
  return rows.join('\n');
}

// records is the open Renovate snapshot. Null order data means the CM read failed.
// The previous preview carries observed attempts across lane and head changes.
export function planOrders(records, orderData, previous, now) {
  // If a PR occurs twice in the tick snapshot, the last record wins.
  const current = new Map(records.map(r => [r.pr, r]));
  const seen = new Map();
  const priorRows = [previous?.entries, previous?.retained ?? []];
  if (priorRows.every(rows => Array.isArray(rows) && rows.every(row => Number.isInteger(row?.pr)))) {
    for (const p of priorRows.flat()) {
      if (!seen.has(p.pr)) seen.set(p.pr, new Map());
      seen.get(p.pr).set(p.head, p);
    }
  }
  const orders = readOrders(orderData);
  const daytime = nextDaytime(now);
  const entries = [], retained = [];
  const prs = new Set([...current.keys(), ...seen.keys(), ...orders.keys()]);

  for (const pr of [...prs].sort((a, b) => a - b)) {
    const r = current.get(pr);
    const prior = seen.get(pr) ?? new Map();
    const live = orders.get(pr) ?? [];
    const keyed = new Map(live.filter(o => o.head).map(o => [o.head, o]));
    const knownHeads = [...prior.values()].filter(p => p.head);
    const last = knownHeads.find(p => p.action !== 'expire' || p.reason === 'preview expired') ?? knownHeads[0];
    const head = HEAD.test(r?.head ?? '') ? r.head : r ? last?.head ?? null : null;
    const otherOrders = [...keyed.values()].filter(o => o.head !== head);
    const previousHead = last?.head ?? (otherOrders.find(o => ACTIVE.has(o.status)) ?? otherOrders[0])?.head;

    if (r && r.lane !== 'LANE-A') {
      const before = prior.get(head);
      const entry = entryFor({ pr, head, lane: r.lane, cls: r.class, kind: orderClass(r), prior: before,
        order: keyed.get(head), obsolete: closed(r), supersedes: previousHead && head && previousHead !== head ? keyFor(pr, previousHead) : null, now });
      if (entry) {
        const priorActive = [...prior.values()].find(p => ACTIVE.has(p.status) && !live.some(o => o.key === p.order_key && TERMINAL.has(o.status)));
        entries.push(decide(r, entry, { ordersReadable: orderData != null, orders: live, priorActive, previous: before, now, daytime }));
      }
    }

    for (const oldHead of new Set([...prior.keys(), ...keyed.keys()])) {
      const before = prior.get(oldHead);
      const order = keyed.get(oldHead);
      if (r?.lane !== 'LANE-A' && r && oldHead === head) continue;
      if (!oldHead && r && head) continue; // The current head resolved an unkeyed read failure.
      const headReadable = HEAD.test(r?.head ?? '');
      const moved = headReadable && oldHead !== r.head;
      const old = entryFor({ pr, head: oldHead, lane: before?.lane, cls: before?.class, kind: before?.order_class,
        prior: before, order, obsolete: !r || closed(r) || moved, now });
      if (!old) continue;
      if (r?.lane === 'LANE-A' || r && !headReadable) {
        retained.push({ ...old, action: moved || before?.action === 'expire' ? 'expire' : 'track',
          reason: moved ? 'PR head changed' : r.lane === 'LANE-A' ? 'lane A has custody' : 'unreadable: current PR head' });
      } else if (r || before?.action !== 'expire' || Date.parse(old.expires_at) > now || ACTIVE.has(order?.status) || ACTIVE.has(old.status)) {
        entries.push({ ...old, action: 'expire', reason: r && !closed(r) ? 'PR head changed' : 'PR left the open queue' });
      }
    }
  }
  return { entries, ...(retained.length ? { retained } : {}), table: tableFor(entries) };
}
