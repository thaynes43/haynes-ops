import { fenceOrder, planOrders } from './lane-orders.mjs';

const HEAD = /^[0-9a-f]{40}$/;
const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()/+:-]{0,127}$/;
const REPO = 'thaynes43/haynes-ops';
const CLASSES = new Set(['fix-check', 'agent-session']);
const LANES = new Set(['LANE-A', 'LANE-B-OWNER', 'LANE-B-AGENT', 'BLOCKED', 'EXCLUDED']);
const ACK_STATUS = new Map([['done', 'done'], ['failed', 'failed'], ['escalate', 'escalated']]);
const TERMINAL = new Set(ACK_STATUS.values());
const CLOSED = new Set(['superseded', 'expired', 'retired', 'create-refused']);
const EASTERN_HOUR = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23',
});

const record = value => value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fullHead = value => typeof value === 'string' && value.length === 40 && HEAD.test(value);
const prNumber = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && Array.from(value).every(nonempty);
const epoch = value => Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
const timestamp = value => typeof value === 'string' && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const generationNumber = value => Number.isSafeInteger(value) && value > 0;
const keyFor = (pr, head) => `wo-${pr}-${head}`;

function parse(value) {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function orderIdentity(order) {
  if (typeof order?.pr !== 'string') return false;
  const pr = Number(order.pr);
  return prNumber(pr) && order.pr === String(pr) && fullHead(order.head) &&
    order.key === keyFor(pr, order.head) && DNS_LABEL.test(order.key);
}

function orderBrief(order) {
  return orderIdentity(order) && CLASSES.has(order.class) && strings(order.failing_checks) &&
    (order.class !== 'fix-check' || order.failing_checks.length > 0);
}

function receiptOrder(order, key) {
  return orderBrief(order) && order.key === key && order.repo === REPO && nonempty(order.reason) &&
    order.status === 'pending' && order.dispatch === 'ready' && order.session == null && order.ack == null &&
    timestamp(order.created) && order.updated === order.created &&
    timestamp(order.expires_at) && order.expires_at > order.created;
}

function readReceipt(key, value) {
  const receipt = parse(value);
  if (!receiptOrder(receipt?.order, key)) return null;
  if (receipt.state === 'awaiting') {
    return receipt.disposition === undefined && receipt.reason === undefined ? receipt : null;
  }
  if (receipt.state !== 'consumed') return null;
  if (receipt.disposition === 'retired') return nonempty(receipt.reason) ? receipt : null;
  if (receipt.disposition !== 'filed' ||
      (receipt.session !== undefined && !nonempty(receipt.session)) ||
      (receipt.ack !== undefined && (!receipt.session || !ACK_STATUS.has(receipt.ack))) ||
      (receipt.orderDisposition !== undefined && (!CLOSED.has(receipt.orderDisposition) || receipt.ack !== undefined))) {
    return null;
  }
  return receipt;
}

function readReceiptSnapshot(snapshot) {
  if (!record(snapshot)) return null;
  const receipts = new Map();
  for (const [key, value] of Object.entries(snapshot)) {
    const receipt = readReceipt(key, value);
    if (!receipt) return null;
    receipts.set(key, receipt);
  }
  return receipts;
}

function filingStep(key, entry, orderData, receipts, now) {
  const result = (action, reason) => ({ key, action, reason });
  if (!epoch(now)) return result('wait', 'filing time unreadable');

  const saved = receipts.get(key);
  if (saved?.state === 'consumed') return result('skip', 'receipt already consumed');
  if (saved && Object.hasOwn(orderData, key)) return result('wait', 'awaiting receipt already has an order');
  if (saved && Date.parse(saved.order.expires_at) <= now) {
    const reason = 'orphan receipt expired without an eligible order insert';
    return { ...result('retire', reason), writes: [{ operation: 'retireReceipt', key, reason }] };
  }
  const blocked = reason => saved
    ? result('wait', 'orphan receipt cannot be resumed with these facts')
    : result('skip', reason);
  if (entry?.action !== 'file') return blocked(`plan action is ${entry?.action}`);
  if (!fullHead(entry.head)) return result('wait', 'incomplete order facts');

  const fence = fenceOrder(entry, orderData, new Set());
  if (!fence.write) return blocked(fence.skip);

  const order = {
    ...JSON.parse(fence.write.value), key, repo: REPO, dispatch: 'ready', failing_checks: entry.failing_checks,
    created: entry.planned_at, updated: entry.planned_at, expires_at: entry.expires_at,
  };
  if (!receiptOrder(order, key)) return result('wait', 'incomplete order facts');
  if (Date.parse(order.expires_at) <= now) return blocked('order intent expired');
  if (saved) {
    if (saved.order.class !== order.class ||
        JSON.stringify(saved.order.failing_checks) !== JSON.stringify(order.failing_checks)) {
      return blocked();
    }
    return { ...result('recover', 'orphan receipt'),
      writes: [{ operation: 'createOrder', key, value: JSON.stringify(saved.order) }] };
  }

  return { key, action: 'file', writes: [
    { operation: 'appendReceipt', key, value: JSON.stringify({ state: 'awaiting', order }) },
    { operation: 'createOrder', key, value: JSON.stringify(order) },
  ] };
}

// Entries carry failing_checks from the exact-head record that produced the plan.
// Sweep expired orphans even after their PR head has left the plan.
export function planFiling(planEntries, orderData, snapshot, now) {
  if (!Array.isArray(planEntries) || Array.from(planEntries).some(entry => !record(entry))) {
    return [{ action: 'wait', reason: 'plan entries unreadable' }];
  }
  const receipts = readReceiptSnapshot(snapshot);
  const unreadable = !receipts ? 'receipts unreadable'
    : !record(orderData) ? 'order store unreadable'
    : !epoch(now) ? 'filing time unreadable' : null;
  if (unreadable) {
    const wait = { action: 'wait', reason: unreadable };
    return planEntries.length ? planEntries.map(entry => ({ key: entry.order_key, ...wait })) : [wait];
  }
  const proposed = (key, entry) => {
    const step = filingStep(key, entry, orderData, receipts, now);
    return step.writes ? { ...step, entry } : step;
  };
  const steps = planEntries.map(entry => proposed(entry.order_key, entry));
  const plannedKeys = new Set(steps.map(step => step.key));
  for (const [key, receipt] of receipts ?? []) {
    if (!plannedKeys.has(key) && receipt.state === 'awaiting' && Date.parse(receipt.order.expires_at) <= now) {
      steps.push(proposed(key, null));
    }
  }
  return steps;
}

class UnreadableFilingSnapshot extends Error {}

async function readFilingState(store) {
  const snapshot = await store.readReceipts();
  if (!record(snapshot)) throw new UnreadableFilingSnapshot('receipts unreadable');
  const receipts = readReceiptSnapshot(snapshot);
  const orders = await store.readOrders();
  if (!record(orders) || !record(orders.data)) throw new UnreadableFilingSnapshot('order store unreadable');
  if (!receipts || !orders.version) throw new Error('unreadable snapshot');
  return { receipts, orders };
}

// appendReceipt is create-only. createOrder and retireReceipt compare the order
// version and require an awaiting receipt. Committing the insert also consumes
// the receipt atomically. A retirement consumes it with a reason and no row.
// Conflicts are no-ops. Unconfirmed writes stop the batch.
export async function fileOrders(steps, store, now) {
  if (!Array.isArray(steps) || Array.from(steps).some(step => !record(step))) {
    return [{ action: 'wait', reason: 'filing steps unreadable' }];
  }
  if (typeof store?.readReceipts !== 'function' || typeof store?.readOrders !== 'function') {
    return [{ action: 'wait', reason: 'filing store unreadable' }];
  }
  const results = [];
  let stopped = false;
  for (const step of steps) {
    const { key, entry } = step;
    if (stopped) {
      results.push({ key, action: 'wait', reason: 'earlier store error' });
      continue;
    }
    if (!step.writes) {
      results.push(step);
      continue;
    }

    let phase = 'read snapshots';
    try {
      let { receipts, orders } = await readFilingState(store);
      if (step.action !== 'file' && !receipts.has(key)) throw new Error('receipt disappeared');
      let current = filingStep(key, entry, orders.data, receipts, now);
      if (current.action === 'file') {
        phase = 'append receipt';
        const appended = await store.appendReceipt(key, current.writes[0].value);
        if (!['created', 'exists'].includes(appended)) throw new Error('unconfirmed append');

        phase = 'read after append';
        ({ receipts, orders } = await readFilingState(store));
        if (!receipts.has(key)) throw new Error('unconfirmed receipt');
        current = filingStep(key, entry, orders.data, receipts, now);
      }

      if (current.action === 'recover') {
        phase = 'create order';
        const created = await store.createOrder(key, current.writes[0].value, orders.version);
        if (!['created', 'exists', 'conflict'].includes(created)) throw new Error('unconfirmed create');
        results.push(created === 'created'
          ? { key, action: 'filed', reason: step.action === 'recover' ? 'recovered orphan receipt' : 'order created' }
          : { key, action: 'noop', reason: created });
      } else if (current.action === 'retire') {
        phase = 'retire receipt';
        const retired = await store.retireReceipt(key, current.reason, orders.version);
        if (!['retired', 'conflict'].includes(retired)) throw new Error('unconfirmed retirement');
        results.push(retired === 'retired'
          ? { key, action: 'retired', reason: current.reason }
          : { key, action: 'noop', reason: retired });
      } else {
        results.push({ key, action: current.action, reason: current.reason });
      }
    } catch (error) {
      results.push(error instanceof UnreadableFilingSnapshot
        ? { key, action: 'wait', reason: error.message }
        : { key, action: 'error', reason: `store error during ${phase}` });
      stopped = true;
    }
  }
  return results;
}

// 'start' is a proposal. Only the runner that atomically claims the order may send one create.
export function decideRun(order, facts) {
  const wait = reason => ({ action: 'wait', reason });
  if (!record(facts)) return wait('runner facts unreadable');
  if (!orderIdentity(order)) return wait('order identity unreadable');
  if (TERMINAL.has(order.status)) return wait(`order is ${order.status}`);
  if (facts.prOpen === false) return { action: 'supersede', reason: 'PR closed' };
  if (facts.prOpen !== true || !fullHead(facts.currentHead)) return wait('current PR head unreadable');
  if (facts.currentHead !== order.head) return { action: 'supersede', reason: 'PR head moved' };
  if (!timestamp(order.expires_at) || !epoch(facts.now)) return wait('order expiry unreadable');
  if (Date.parse(order.expires_at) <= facts.now) return { action: 'expire', reason: 'order expired' };
  if (order.status !== 'pending' || order.dispatch !== 'ready' || order.session != null) return wait(`order is ${order.status}`);
  if (!orderBrief(order)) return wait('order brief data unreadable');

  const hour = Number(EASTERN_HOUR.format(facts.now));
  if (hour < 9 || hour >= 20) return wait('outside New York start window');

  const { key: name, head } = order;
  const { sessions, createWindow, expectedChecks } = facts;
  if (!Array.isArray(sessions) || Array.from(sessions).some(s => !record(s) ||
      typeof s.name !== 'string' || s.name.trim() !== s.name || !DNS_LABEL.test(s.name) || typeof s.active !== 'boolean' ||
      (s.idempotencyKey != null && typeof s.idempotencyKey !== 'string'))) return wait('session list unreadable');
  if (sessions.some(s => s.name === name || s.idempotencyKey === name || s.name.startsWith(`${name}-`))) {
    return wait('session for this order already exists');
  }
  if (sessions.some(s => s.active)) return wait('caller already has a concurrent session');
  if (!epoch(createWindow?.startsAt) || !epoch(createWindow?.endsAt) ||
      createWindow.startsAt > facts.now || createWindow.endsAt <= facts.now ||
      !Number.isSafeInteger(createWindow.count) || createWindow.count < 0) return wait('hourly create window unreadable');
  if (createWindow.count >= 1) return wait('hourly create limit reached');

  if (!strings(expectedChecks)) return wait('expected check catalogue unreadable');
  const catalogue = new Set(expectedChecks);
  const names = order.failing_checks.filter(name => name.trim() === name && CHECK_NAME.test(name) && catalogue.has(name));
  const droppedChecks = order.failing_checks.length - names.length;
  if (order.class === 'fix-check' && !names.length) return { ...wait('no recognised failing checks'), droppedChecks };
  return { action: 'start', name, droppedChecks, data: {
    pr: Number(order.pr), head, order_class: order.class, failing_checks: names,
  } };
}

// The adapter verifies provenance and supplies the selected key, the raw ledger
// receipt and whether the order read was authoritative. Applying requires an atomic
// update to the order and the existing consumed receipt at their observed versions.
export function applyAck(order, report, observation) {
  const retry = reason => ({ action: 'retry', reason });
  const dead = reason => ({ action: 'dead', reason });
  if (!record(report) || report.head == null || report.session == null || report.outcome == null) {
    return retry('report unreadable');
  }
  if (!record(observation) || !nonempty(observation.key)) return retry('acknowledgement observation unreadable');

  const { key, receipt: rawReceipt, authoritative } = observation;
  const receipt = readReceipt(key, rawReceipt);
  const consumed = receipt?.state === 'consumed' ? receipt : null;
  const row = record(order) && orderIdentity(order) && order.key === key ? order : null;
  const identity = row ?? consumed?.order;
  if (!identity) return retry('order and consumed receipt unavailable');
  if (report.head !== identity.head || !ACK_STATUS.has(report.outcome)) {
    return { action: 'reject' };
  }

  if (consumed?.disposition === 'retired') return dead('receipt retired');
  const disposition = consumed?.orderDisposition ?? row?.disposition;
  if (CLOSED.has(disposition)) return dead(`order is ${disposition}`);
  if (consumed?.session !== undefined && (consumed.session !== key || consumed.session !== report.session)) {
    return dead('consumed receipt binds a different session');
  }
  if (consumed?.ack !== undefined) return { action: consumed.ack === report.outcome ? 'noop' : 'reject' };

  if (report.session !== key || (row?.session != null && row.session !== key)) {
    return authoritative === true
      ? dead('report or bound session differs from the deterministic session name')
      : retry('session mismatch requires an authoritative read');
  }

  const status = ACK_STATUS.get(report.outcome);
  if (TERMINAL.has(row?.status)) {
    if (row.session == null || ACK_STATUS.get(row.ack) !== row.status) return retry('terminal acknowledgement unreadable');
    return { action: row.ack === report.outcome && row.status === status ? 'noop' : 'reject' };
  }
  if (row?.status !== 'claimed' || row.session == null) return retry('bound claim unavailable');
  if (row.ack != null) return retry('claim already carries an acknowledgement');
  if (!consumed) return retry('consumed receipt unavailable');
  return {
    action: 'apply', order: { ...row, status, ack: report.outcome },
    receiptUpdate: { session: report.session, ack: report.outcome },
  };
}

function completeRecord(r) {
  if (!LANES.has(r.lane) || !nonempty(r.class) || !nonempty(r.reason) ||
      !['open', 'OPEN'].includes(r.state) || !strings(r.findings) ||
      !strings(r.files) || r.files.includes('<file list truncated>') ||
      !record(r.checks) || !['pending', 'missing', 'failing', 'stale'].every(k => strings(r.checks[k]))) {
    return false;
  }
  if (r.cluster_effect_wait !== null &&
      !(record(r.cluster_effect_wait) && nonempty(r.cluster_effect_wait.waits_for))) return false;
  if (r.retry === null) return r.lane !== 'BLOCKED' || !['check-failing', 'check-failing-after-retry'].includes(r.class);
  return record(r.retry) && nonempty(r.retry.state) && (r.retry.why == null || nonempty(r.retry.why)) &&
    Array.isArray(r.retry.history) && Array.from(r.retry.history).every(e =>
      record(e) && fullHead(e.head) && nonempty(e.status) && (e.outcome === null || nonempty(e.outcome)));
}

function completeRecords(records, inventory) {
  if (!Array.isArray(records) || !Array.isArray(inventory) || records.length !== inventory.length) return false;
  const remaining = new Map();
  for (const item of inventory) {
    if (!record(item) || !prNumber(item.pr) || !fullHead(item.head) || remaining.has(item.pr)) return false;
    remaining.set(item.pr, item.head);
  }
  for (const r of records) {
    if (!record(r) || remaining.get(r.pr) !== r.head || !remaining.delete(r.pr) || !completeRecord(r)) return false;
  }
  return remaining.size === 0;
}

// A shared sequencer issues generation before the run collects facts. The previous
// generation is read with its plan version and the publisher writes both by CAS.
export function preparePlanPublication(observation) {
  if (!record(observation)) return { action: 'wait', reason: 'publication observation unreadable' };
  const { records, inventory, orderData, previous, generation, startedAt, sourceUpdated, cap = 128_000 } = observation;
  const keep = reason => ({ action: 'keep', reason });
  if (!generationNumber(generation) || !timestamp(startedAt) || !Number.isSafeInteger(cap) || cap < 1) {
    return keep('invalid publication limits');
  }
  if (!completeRecords(records, inventory)) return keep('incomplete records snapshot');
  if (!record(orderData)) return keep('order store unreadable');
  const prior = parse(previous?.value);
  if (previous !== null && (!previous?.version || !generationNumber(prior?.generation) || !timestamp(prior.started_at) ||
      (prior.status !== 'oversize' && (!Array.isArray(prior.entries) || !Array.isArray(prior.retained ?? []))))) {
    return keep('previous plan unreadable');
  }
  if (prior && prior.generation >= generation) return keep('previous plan generation is as recent or newer');

  const metadata = { generation, started_at: startedAt, ...(timestamp(sourceUpdated) ? { source_updated: sourceUpdated } : {}) };
  const fits = value => Buffer.byteLength(value, 'utf8') <= cap;
  const full = JSON.stringify({ ...metadata, ...planOrders(records, orderData, prior, Date.parse(startedAt)) });
  const value = fits(full) ? full : JSON.stringify({ generation, started_at: startedAt, status: 'oversize' });
  return fits(value) ? { action: 'write', expectedVersion: previous?.version ?? null, value } : keep('plan exceeds cap');
}
