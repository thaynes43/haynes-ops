# CNPG restore runbook (database from the object store)

How to recover a CloudNativePG database into a **new** cluster beside the live one. First
done on 2026-12-29 with `ytdrivarr-postgres16` (OP560). The other clusters use the same
method, but nobody has tried it on them.

This is a practice, or the first half of a real recovery. Moving an app to the recovered
data is not covered here. For Authentik, see the rollback notes in
[tier4-component-playbooks.md](tier4-component-playbooks.md).

## The cluster

The exact file is in commit `0b49e568a` (#5635). Commit `7130ee5d4` (#5636) removed it. How to
bring it back, the steps and the cost are in
[volsync-restore.md](volsync-restore.md#practice-restore-beside-the-live-volume).

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: ytdrivarr-postgres16-restore-test
spec:
  instances: 1
  imageName: <the same image as the live cluster>
  monitoring:
    enablePodMonitor: false
  bootstrap:
    recovery:
      source: ytdrivarr-postgres16
      database: ytdrivarr            # without these two the operator adds an `app`
      owner: ytdrivarr               # database and role
  externalClusters:                  # where to read the backup from
    - name: ytdrivarr-postgres16
      barmanObjectStore:
        serverName: ytdrivarr-postgres16-v1   # copy it from the live cluster.yaml
        # destinationPath, endpointURL and s3Credentials as in the live cluster
  # NO backup: section
```

- **No `backup:` section, and no `ScheduledBackup`.** Without them CNPG uploads no WAL, takes
  no backup and applies no retention. With the live path and `serverName`, a test cluster
  could damage the live backups. The credentials can write, so only this setting protects
  the bucket.
- **No PodMonitor.** The CNPG alert rules then never see the test cluster. With one, a test
  cluster in `database` would raise `CNPGBackupStale`, because it has no backup.
- Keep `max_connections` and the other settings of the live cluster.
- Never point the live cluster's own `bootstrap.recovery` at anything for a practice.

A database restore takes no lock in the object store.

## How to check

`scripts/restore-proof/restore_proof.py database` compares the rows of every table and the
database system identifier. For a small database, also compare a digest of all rows. Run
this on both sides:

```sql
select relname, (xpath('/row/c/text()', query_to_xml(format(
  'select coalesce(md5(string_agg(md5(t::text), '''' order by md5(t::text))), ''empty'') as c from %I.%I t',
  schemaname, relname), false, true, '')))[1]::text
from pg_stat_user_tables order by 1;
```

## Result on 2026-12-29

- Ready 58 seconds after creation.
- All 9 tables had the same row counts and the same digests as the live database.
- WAL replay works. The base backup was from 05:00 UTC. The last restored change was from
  09:30 UTC the same day.

## Traps

- **`ContinuousArchiving: True` on the test cluster does not mean that it uploads.** Without
  a `backup:` section, CNPG skips each WAL file and reports success. `pg_stat_archiver`
  counts the skipped files as archived.
- To see whether a cluster uploads, look in its pod log for
  `Executing barman-cloud-wal-archive`. The live cluster logs it for each file. The test
  cluster logged none.
- A few failed archive attempts during the recovery are normal. CNPG sets
  `archive_command` to `false` until the recovery is done.
- A large database downloads its whole base backup from S3. Look at the size first.

## Not tested

- Recovery to a chosen point in time. The practice recovered to the newest WAL.
- Moving an app to the recovered cluster.
- The clusters `postgres16`, `postgres16-pgvecto` and `openproject-db`.
