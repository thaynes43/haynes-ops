# Filing an upgrade order and running its session

OP1084 is an offline design. Nothing here is installed. The planner stays a library and the plan publisher is deferred. [OP1083 decision 11508](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1083#activity-11508)

## Order states and ownership

| State | Who moves it |
|---|---|
| Eligible `file` row | The planner previews one exact PR head. The filer uses `fenceOrder` with fresh order and receipt snapshots. |
| Receipted | The filer appends the key and the intended order payload to `upgrade-ledger`. The receipt is immutable. |
| `pending`, `dispatch: ready` | The filer creates the headed key in `upgrade-work-orders`. It uses the existing single-encoded JSON shape with string `pr`, `repo`, `class`, `reason`, `status`, `created` and `updated`, plus the key, full head, dispatch marker, failing check names and expiry. Legacy pending rows await their own consumer. |
| `claimed` | The v2 runner atomically reserves the row and binds the exact session name before any create request. A claimed row waits for a report or retirement. |
| `done`, `failed`, `escalated` | The acknowledgement reader records the session's terminal report. The runner also uses `failed` with disposition `superseded` or `expired` to retire an order without a report. All three statuses are terminal to the planner. |

## Filing and crash recovery

1. For each eligible row, take the check names from the record at the same full head. Read both stores. An unreadable ledger or order store stops writes. An existing key or a pending or claimed order for that PR fences the new write.
2. Atomically append one receipt for `wo-<PR>-<full head>` to `upgrade-ledger`. An append race uses the winning receipt. Before this step, a crash leaves neither object and a fresh pass can plan normally.
3. Re-read the receipt and orders, then insert that exact payload into `upgrade-work-orders` using the order snapshot's `resourceVersion`. The write is create-only per key. A conflict is a no-op for this pass. A lost reply stops the batch. If the write landed, the next pass sees the key and skips it.

If a crash leaves only the receipt, the next pass reports an orphan. It can finish the original insert from the receipt while a fresh plan still marks that exact head and class eligible with the same failing checks and the original receipt is unexpired. This recovery appends no new receipt. Changed facts leave the receipt spent. A different head has a different key.

A missing order must reliably mean the insert never landed. Before enabling filing, keep a terminal marker for every completed key while an orphan could be replayed. Keep the receipt or a durable consumed-key index even after payloads and sessions are retired. The current ledger rotates events and `dev-env-ops` prunes terminal rows, so prove both retention rules and the storage limit together. Pause filing before a store would have to evict a consumed key.

## Starting a session and acknowledging it

The coordinator's 2026-12-07 read recorded CallerPolicy `dev-env-system/upgrade-agent.upgrade-shepherd` for ServiceAccount `upgrade-agent/upgrade-shepherd`. It allows one concurrent session, one create per hour, one escalation, four queued and four queued urgent. The `wo-` entry is lane `upgrade`, kind `remote`, profile `ops`, repo `haynes-ops`, model `claude-opus-5-5`, `staleAfter: 180m` and `onUnreported: failed`. Its brief still says “This lane's work has not moved to dev-env v2 yet ... Change nothing”. The operator has `--enable-summoned-lanes=true` and no `--summon-create-kinds` flag. [OP1084](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1084)

Read the caller's session list and hourly count before proposing a start. Wait for a pending row without the ready marker, a claimed row, any matching session even if it has ended, an occupied concurrent slot or a spent hourly quota. An unreadable list or count also waits. The runner requests no queue slots. The policy remains the authority on limits and refusals.

Use the order key as both `name` and `idempotencyKey`. It fits the client's DNS label limit of 63 characters. Send `mode: remote`, `lane: upgrade` and brief data consisting of the PR number, full head, order class and failing check names. The policy supplies the brief and the remaining session settings. Read by exact name or key before creating, as the [curation caller](../../kubernetes/main/apps/upgrade-agent/cigar-curation/app/resources/summon.sh) does. Treat an HTTP refusal, including 409, as a stop and record it. Only a response or read naming the exact session confirms the start.

Two readers can both propose a start. Only the one that atomically changes `pending` to `claimed` may send the request. Recheck the live head and caller capacity immediately before sending. Commit the claim before sending one POST. After a crash or unconfirmed response, later passes only read for that session. The API can give a repeated key a suffixed name after a session ends. The claim therefore stays spent even if a crash before POST costs the order its start. A suffixed name is a contract breach and can never take the order. The brief must check the exact name and head again before doing work.

Read the terminal result from the operator's report for the claimed session. Match the session name and the full head, then compare-and-set the order status, acknowledgement and `updated` together. Map `done` to `done`, `failed` to `failed`, and `escalate` to `escalated`. After a conflict or lost reply, read again. An identical report is a no-op. A different head, unknown session or different outcome after a terminal report is rejected. If the order was already retired, a late report cannot change it.

## Head moves, expiry and pages

A closed PR or a moved head supersedes the old order. The runner records the terminal disposition with an ISO `updated` timestamp and never restarts it, even if the head returns. The planner can then file an eligible new head. Any old live session still occupies the caller's slot and must stop work when its head check fails. A seven-day preview expiry also retires the order. The 180-minute operator timeout is separate and can supply a `failed` report for an unreported session. Neither expiry releases a consumed key for another create.

Planning, ordinary waits, receipt recovery, supersession, expiry, refusal, duplicate or rejected reports, and a `failed` or `escalate` acknowledgement only record state or diagnostics. None pages anyone. An escalation acknowledgement can be read by a separately approved escalation route.

The offline publication helper keeps the previous plan when the independent PR inventory and records disagree or any record is partial. It caps the serialized payload and uses a small marker for oversize output. Publication requires a write conditioned on the previous version and a run start time newer than the saved one. [OP1083 review 11504](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1083#activity-11504)

## Remaining gates to a first real order

| Gate | Owner | Evidence needed |
|---|---|---|
| Replace the placeholder brief for the `wo-` entry | Dev-env coordinator and Tom, [OP609](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/609) | Approved brief that checks the exact session name and head, treats data as input, preserves approval rules and reports a terminal result. |
| Enable remote summon creates for the caller | Dev-env coordinator and Tom, OP609 | Reviewed operator setting and admission proof for the `upgrade-shepherd` identity and existing limits. |
| Choose where the filer and runner can run | Night lane owner, [OP733](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/733) | Running, Pending and Failed cases preserve F4, health and morning results. OP1083 review 11504 explains how the previous placement changed them. |
| Give v2 exclusive custody of headed keys | OP601 upgrade coordinator and dev-env coordinator | The existing `dev-env-ops` watcher and its cleanup cannot launch, requeue or prune a v2 order. Demonstrate one atomic claim, report writeback and durable consumed keys across ledger rotation and order retention. |
| Ship the modules and connect fresh inputs and stores | OP601 upgrade coordinator, with the night lane owner for shared stores | Reviewed ConfigMap wiring and bounded storage, exact-head input, create-only insert and versioned writes. Prove lost replies, stale heads and contention against the actual adapters. If a publisher is later approved, require complete inventory and versioned writes. |
| Approve the canary and prove revert | Night lane owner, [OP548](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/548), [OP556](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/556) and [OP753](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/753) | One bounded canary with verification and a revert drill with recovery evidence. OP601 and Tom approve the first real order and session window. |
