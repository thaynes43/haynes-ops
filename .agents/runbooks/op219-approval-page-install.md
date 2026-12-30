# Held install plan for the phone approval page (OP219)

Tom's public-access decision is pending. All five Flux Kustomizations in the draft are suspended. The app image pin is a deliberate placeholder.

## Changes since OP219 note 15893

- The two copies share a 1 GiB CephFS volume that records which passkeys can still be used. Deleting the file cuts both copies off on their next check, even if a database row is restored. An answer already sent can finish. Authentik token revocation can still need attention if the phone's database record was unreadable.
- The new-phone notice adds one operator call and a ledger written by the operator and keeper. Five new notices can be stored each day. The keeper uses its existing push credentials.
- Face ID and the phone's passcode both work. A synced passkey can also be used from other devices on the same Apple account. Removing that entry stops all devices that share it.
- The shared ingress currently normalizes doubled slashes. The proposal needs an approval-only listener on the same external Traefik, a tunnel rule for the exact host and a check that direct origin traffic cannot supply a forged client address.
- The three Traefik replicas need a shared rate bucket to enforce four requests per second and a burst of 16 across replicas.
- Besides the generated client secret, the deploy operator must provide the approved account's subject, a database password and the app's sealing key and generation. The keeper and operator image changes need their own review.

The runbook is being verified against the pinned repo and a disposable Kubernetes API.
