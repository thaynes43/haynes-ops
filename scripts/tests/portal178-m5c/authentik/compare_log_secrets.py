#!/usr/bin/env python3
"""Evaluate disposable Authentik records and PostgreSQL logs without printing values."""

from base64 import b64encode
import csv
import json
from pathlib import Path
import sys

from test_log_secrets import (
    CERT_FAILURE, CLIENT_SECRETS, CODE, CONSTRAINT, ENCODED_INVITATION, EXCEPTION,
    INVITATION, JWT, MISSING_CODE, NESTED, PG_CONTROL, PG_OPERATIONAL, RECOVERY, REFRESH,
    REQUEST_ID, STD_EXCEPTION, TERSE_CONSTRAINT, TERSE_MARKER,
    ProofError, require,
)


def records_from(logs):
    for line in logs.splitlines():
        if not line.startswith("{"):
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(record, dict):
            yield record


def by_event(records, event):
    return [record for record in records if record.get("event") == event]


def lines_with(logs, markers):
    return sum(any(marker in line for marker in markers) for line in logs.splitlines())


def compare(phase, app, pg_stderr, pg_csv, key):
    candidate = phase == "candidate"
    app_logs = app.read_text(errors="replace")
    pg_logs = pg_stderr.read_text(errors="replace")
    csv_logs = pg_csv.read_text(errors="replace")
    records = list(records_from(app_logs))
    key_lines = [line[:24] for line in key.read_text().splitlines()[1:-1]]
    require(bool(key_lines), "throwaway key fixture")
    rows = [row for row in csv.reader(csv_logs.splitlines(keepends=True)) if len(row) >= 20]
    primary = [row for row in rows if row[12] == "23514" and CONSTRAINT in row[13]]
    other_role_errors = sum(row[1] == "postgres" and PG_CONTROL == row[13] for row in rows)
    operational = sum(row[1] == "authentik" and row[11] == "LOG" and PG_OPERATIONAL == row[13] for row in rows)
    require(other_role_errors > 0 and PG_CONTROL in pg_logs, "other role retained database error logs")
    require(operational > 0 and PG_OPERATIONAL in pg_logs, "Authentik retained operational database logs")
    require(bool(primary) != candidate, "unexpected certificate error visibility in PostgreSQL CSV")

    markers = {
        "code_miss": [MISSING_CODE],
        "code_wrong_app": [CODE],
        "refresh_wrong_app": [REFRESH],
        "invitation_query": [INVITATION, ENCODED_INVITATION, ENCODED_INVITATION.lower()],
        "recovery_path": [RECOVERY],
        "exception_text": [EXCEPTION, STD_EXCEPTION],
        "nested_values": [NESTED, JWT],
        "client_auth": [
            *CLIENT_SECRETS,
            *(b64encode(f"op1613-{label}:{secret}".encode()).decode()
              for label, secret in zip(("issuer", "other"), CLIENT_SECRETS, strict=True)),
        ],
        "private_key": key_lines,
    }
    app_counts = {kind: lines_with(app_logs, values) for kind, values in markers.items()}
    pg_counts = {
        "stderr_private_key": lines_with(pg_logs, key_lines),
        "csv_private_key": lines_with(csv_logs, key_lines),
        "error_statement": sum(any(part in row[19] for part in key_lines) for row in primary),
        "error_detail": sum(any(part in row[14] for part in key_lines) for row in primary),
    }
    zero_credential_lines = not any(app_counts.values()) and not any(pg_counts.values())
    print(json.dumps({
        "phase": phase, "python": app_counts, "postgresql": pg_counts,
        "certificate_database_errors": len(primary), "other_role_database_errors": other_role_errors,
        "authentik_operational_records": operational,
        "zero_credential_lines": zero_credential_lines,
    }, sort_keys=True))

    code_miss = by_event(records, "Code does not exist")
    refresh_miss = by_event(records, "Refresh token does not exist")
    require(bool(by_event(records, "Invalid code: invalid client or code has expired")), "wrong app code warning")
    require(any(row.get("level") == "warning" and "code" in row for row in code_miss), "missing code warning")
    require(any(row.get("level") == "warning" and "token" in row for row in refresh_miss), "wrong app refresh warning")
    require(any(row.get("reason") == "check_violation" for row in by_event(records, CERT_FAILURE)), "discovery exception event")
    require(app_counts["code_wrong_app"] == 0, "wrong app code stayed out of logs")
    require(app_counts["client_auth"] == 0, "client authentication stayed out of logs")
    require(zero_credential_lines == candidate, "unexpected zero-credential verdict")

    fields = {"event", "level", "method", "status", "runtime", "request_id"}
    ordinary = [
        row for row in by_event(records, "/application/o/op1613-issuer/jwks/")
        if row.get("request_id") == REQUEST_ID
    ]
    require(any(fields <= row.keys() and row["method"] == "GET" and row["status"] == 204
                and row["level"] == "info" and type(row["runtime"]) is int
                and row["runtime"] >= 0 for row in ordinary), "ordinary request diagnostics preserved")
    print(json.dumps({"phase": phase, "ordinary_request_fields": sorted(fields)}))

    if candidate:
        require(CONSTRAINT not in pg_logs, "candidate certificate error in PostgreSQL stderr")
        require(bool(by_event(records, "/if/flow/op1613-fixture/")), "invitation path shape preserved")
        require(bool(by_event(records, "/recovery/use-token/[redacted]/")), "recovery path shape preserved")
        structured = by_event(records, "Disposable structured exception")
        require(any(row.get("reason") == "fixture_error" and row.get("level") == "error"
                    and any(frame.get("exc_type") == "ValueError" and frame.get("frames")
                            for frame in row.get("exception", [])) for row in structured),
                "exception kind, reason and frames preserved")
    else:
        expected_leaks = {"code_miss", "refresh_wrong_app", "invitation_query", "recovery_path",
                          "exception_text", "nested_values"}
        require(all(app_counts[kind] > 0 for kind in expected_leaks), "baseline did not expose each expected kind")
        require(all(pg_counts.values()), "baseline did not expose key in statement, detail and both sinks")
        terse_details = sum(
            TERSE_CONSTRAINT in row[13] and TERSE_MARKER in row[14] and not row[19] for row in rows
        )
        require(terse_details > 0 and TERSE_MARKER not in pg_logs, "terse CSV detail control")
        print(json.dumps({"phase": phase, "terse_csv_detail_records": terse_details}))


if __name__ == "__main__":
    try:
        phase, *names = sys.argv[1:]
        compare(phase, *(Path(name) for name in names))
    except (ProofError, OSError, csv.Error, TypeError, ValueError) as exc:
        label = str(exc) if isinstance(exc, ProofError) else type(exc).__name__
        sys.exit("OP1613 log comparison failed: " + label)
