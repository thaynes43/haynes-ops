"""Counts one Home Assistant config volume. Reads only, prints only counts, sizes, times
and digests as one JSON line. Never prints file contents.

Runs twice with the same arguments, so the two lines can be compared:
in the check Job on the restored volume, and in the live pod on /config.

usage: check_volume.py ROOT BEFORE_EPOCH [SCRATCH_DIR]
  BEFORE_EPOCH  a moment shortly before the backup. Files and recorder rows from before
                it must be the same on both sides.
  SCRATCH_DIR   only for the restored volume: copy the recorder database there and run
                SQLite's integrity check on the copy.
"""
import hashlib
import json
import os
import shutil
import sqlite3
import stat
import sys
import time

ROOT, BEFORE = sys.argv[1], float(sys.argv[2])
SCRATCH = sys.argv[3] if len(sys.argv) > 3 else None
OLD = BEFORE - 7 * 86400  # not touched for a week: very unlikely to change today
HASH_LIMIT = 5 * 1024 * 1024
BUCKETS = 2048
DB = "home-assistant_v2.db"


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))


started = time.time()
out = {"root": ROOT, "before": iso(BEFORE)}
files = dirs = links = size = unreadable = old_files = old_hashed = 0
newest = 0.0
groups = {}
buckets = [0] * BUCKETS  # XOR of per-file digests, so the walk order does not matter
for base, subdirs, names in os.walk(ROOT):
    if base == ROOT and "lost+found" in subdirs:
        subdirs.remove("lost+found")
    dirs += len(subdirs)
    for name in names:
        path = os.path.join(base, name)
        rel = os.path.relpath(path, ROOT)
        try:
            st = os.lstat(path)
        except OSError:  # deleted while walking the live volume
            unreadable += 1
            continue
        if stat.S_ISLNK(st.st_mode):
            links += 1
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        files += 1
        size += st.st_size
        newest = max(newest, st.st_mtime)
        top = rel.split(os.sep)[0] if os.sep in rel else "(top level)"
        group = groups.setdefault(top, [0, 0])
        group[0] += 1
        group[1] += st.st_size
        if st.st_mtime >= OLD:
            continue
        digest = hashlib.sha256(f"{rel}\0{st.st_size}\0{int(st.st_mtime)}\0".encode("utf-8", "surrogateescape"))
        if st.st_size <= HASH_LIMIT:
            try:
                with open(path, "rb") as handle:
                    digest.update(handle.read())
                old_hashed += 1
            except OSError:
                unreadable += 1
                continue
        old_files += 1
        bucket = int.from_bytes(hashlib.sha256(rel.encode("utf-8", "surrogateescape")).digest()[:4], "big") % BUCKETS
        buckets[bucket] ^= int.from_bytes(digest.digest()[:3], "big")
out.update(files=files, dirs=dirs, symlinks=links, bytes=size, unreadable=unreadable, newest_file=iso(newest),
           old_files=old_files, old_files_content_hashed=old_hashed,
           groups={key: groups[key] for key in sorted(groups)})

out["exists"] = {name: os.path.isfile(os.path.join(ROOT, name)) for name in
                 ("configuration.yaml", "secrets.yaml", ".storage/core.config_entries",
                  ".storage/core.entity_registry", ".storage/auth", DB)}
parsed, broken = 0, []
storage = os.path.join(ROOT, ".storage")
for name in sorted(os.listdir(storage)):
    path = os.path.join(storage, name)
    if not os.path.isfile(path):
        continue
    try:
        with open(path, "rb") as handle:
            json.loads(handle.read())
        parsed += 1
    except (OSError, ValueError):
        broken.append(name)
out["storage_json"] = {"parsed": parsed, "not_json": broken}

# The recorder. The live file is only opened read-only, for two short indexed reads. The
# restored one is copied first: SQLite must replay its write-ahead log to read it, and the
# restored volume is mounted read-only.
source = os.path.join(ROOT, DB)
if os.path.isfile(source):
    recorder = {"bytes": os.path.getsize(source)}
    try:
        if SCRATCH:
            for suffix in ("", "-wal"):
                if os.path.isfile(source + suffix):
                    shutil.copyfile(source + suffix, os.path.join(SCRATCH, DB + suffix))
            source = os.path.join(SCRATCH, DB)
            db = sqlite3.connect(source)
            recorder["quick_check"] = db.execute("pragma quick_check(1)").fetchone()[0][:80]
        else:
            db = sqlite3.connect(f"file:{source}?mode=ro", uri=True, timeout=5)
        recorder["state_rows_in_hour_before"] = db.execute(
            "select count(*) from states where last_updated_ts >= ? and last_updated_ts < ?",
            (BEFORE - 3600, BEFORE)).fetchone()[0]
        recorder["newest_state"] = iso(db.execute("select max(last_updated_ts) from states").fetchone()[0])
        db.close()
    except (OSError, sqlite3.Error, TypeError) as error:
        recorder["error"] = type(error).__name__
    out["recorder"] = recorder

out["seconds"] = round(time.time() - started, 1)
out["buckets"] = "".join(f"{value:06x}" for value in buckets)
print(json.dumps(out, sort_keys=True))
