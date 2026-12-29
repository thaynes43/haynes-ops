// OP1575: a made-up upgrade-ledger filled to an exact size, as rotation leaves the real one: next
// to nothing free. Every added item was merged by Renovate, so nothing is owed for it.
// H = upgrade-history.mjs; the merges run hourly from `since` (ISO); returns a new document.
export function fillHistory(H, seed, bytes, since) {
  const doc = structuredClone(seed), size = () => H.sizeOf(H.historyManifest(doc, '1'));
  const start = Date.parse(since);
  let n = 0;
  const grow = count => { for (const end = n + count; n < end; n++) {
    const id = `renovate-pr:${String(n).padStart(24, '0')}`, pr = 100000 + n;
    doc.items[id] = { name: `ghcr.io/example/bulk${pr}`, from: '1.0.0', to: '1.1.0', type: 'minor', pr };
    doc.events.push(H.makeEvent({ item_id: id, type: 'merged', from: null, to: 'merged_unverified', at: new Date(start + n * 36e5).toISOString(), actor: { kind: 'renovate', login: 'renovate[bot]' },
      recorded_by: 'backfill', attempt: 1, reason: 'made-up merge', carrier: { repo: 'thaynes43/haynes-ops', pr }, evidence: { merge_commit: 'a'.repeat(40) } }));
  } };
  const before = size(); grow(100);
  const each = (size() - before) / 100;
  grow(Math.floor((bytes - size()) / each) - 2);
  for (const e of doc.events.slice(-20)) e.reason += 'x'.repeat(Math.min(900, Math.max(0, bytes - size())));
  if (size() !== bytes) throw new Error(`fillHistory: ${size()} bytes, not ${bytes}`);
  return doc;
}
