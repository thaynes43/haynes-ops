"""Drive the exact rendered Job against a disposable OpenProject and PostgreSQL."""

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time


POSTGRES = "postgres:17@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f"
NETWORK = f"op1582-proof-{secrets.token_hex(4)}"
DB = f"{NETWORK}-db"
CACHE = f"{NETWORK}-cache"
WEB = f"{NETWORK}-web"
AGENT_TOKEN, DUET_TOKEN, NEXT_TOKEN = (f"opapi-{secrets.token_hex(32)}" for _ in range(3))
INVALID_TOKEN = "opapi-" + secrets.token_hex(32).upper() + "X"
TOKEN_SHAPE = re.compile(r"opapi-[0-9a-f]{64}", re.IGNORECASE)
CLEAN_ENV = {key: os.environ[key] for key in ("PATH", "HOME") if key in os.environ}


class Failure(Exception):
    pass


def check(condition, message):
    if not condition:
        raise Failure(message)


def docker(*args, label, env=None, stdin=None, expected=0, timeout=300):
    result = subprocess.run(
        ["docker", *args],
        env={**CLEAN_ENV, **(env or {})},
        input=stdin,
        text=True,
        capture_output=True,
        timeout=timeout,
        check=False,
    )
    output = result.stdout + result.stderr
    check(
        not TOKEN_SHAPE.search(output) and INVALID_TOKEN not in output,
        f"{label} emitted a token",
    )
    if expected is not None:
        check(result.returncode == expected, f"{label} exited {result.returncode}")
    return result


def wait_for(label, *probe):
    for _ in range(90):
        if docker(*probe, label=label, expected=None, timeout=10).returncode == 0:
            return
        time.sleep(2)
    raise Failure(f"{label} did not become ready")


def sql(statement):
    return docker(
        "exec", "-i", DB, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
        "-U", "openproject", "-d", "openproject", label="Postgres assertion", stdin=statement,
    ).stdout.strip()


def snapshot():
    tables = ("users", "members", "member_roles", "tokens", "notifications", "good_jobs", "settings", "auth_providers")
    values = [
        f"'{table}', (SELECT json_agg(t ORDER BY id) FROM {table} t)"
        for table in tables
    ]
    return json.loads(sql("SELECT json_build_object(" + ", ".join(values) + ");"))


def counts(rows):
    return {key: len(value or []) for key, value in rows.items()}


def api(token, method, path, *, statuses=(200,), body=None):
    config = [
        f'url = "http://127.0.0.1:8080{path}"',
        f'request = "{method}"',
        f'header = "Authorization: Bearer {token}"',
        'write-out = "\\n%{http_code}"',
    ]
    if body is not None:
        config += [
            'header = "Content-Type: application/json"',
            "data = " + json.dumps(json.dumps(body)),
        ]
    response = docker(
        "exec", "-i", WEB, "curl", "--silent", "--show-error", "--max-time", "20",
        "--config", "-", label=f"{method} {path}", stdin="\n".join(config) + "\n",
    ).stdout
    raw, _, status = response.rpartition("\n")
    check(int(status) in statuses, f"{method} {path} returned HTTP {status}, expected {statuses}")
    return int(status), json.loads(raw) if raw else None


def fixture_and_proof(render):
    job = json.loads((render / "job.json").read_text())
    dry_job = json.loads((render / "dry-run-job.json").read_text())
    web = json.loads((render / "web.json").read_text())
    cache = json.loads((render / "cache.json").read_text())
    pod = job["spec"]["template"]["spec"]
    app = pod["containers"][0]
    dry_app = dry_job["spec"]["template"]["spec"]["containers"][0]
    env = {entry["name"]: entry["value"] for entry in app["env"] if "value" in entry}
    dry_env = {entry["name"]: entry["value"] for entry in dry_app["env"] if "value" in entry}
    check(job["metadata"]["name"] == "openproject-duet-user" and
          dry_job["metadata"]["name"] == "openproject-duet-user-dry-run", "Job names differ from the runbook")
    check(env.pop("DRY_RUN") == "false" and dry_env.pop("DRY_RUN") == "true", "Job mode differs")
    configured_roles = json.loads(env.pop("EXPECTED_ROLE_NAMES"))
    check(isinstance(configured_roles, list) and all(isinstance(name, str) for name in configured_roles),
          "real Job role names must be a JSON array of strings")
    image = app["image"]
    check(dry_app["image"] == image and dry_app["command"] == app["command"],
          "dry and real Job images or commands differ")
    check(image == f"{web['image']['repository']}:{web['image']['tag']}", "Job and web image differ")
    check(env == dry_env == web["env"], "Job and web environment differ")
    check(pod["automountServiceAccountToken"] is False, "Job mounts a service account token")
    check(pod["enableServiceLinks"] is False, "Job gets service variables that OpenProject reads as settings")
    check(app["securityContext"] == {**web["securityContext"], "readOnlyRootFilesystem": True},
          "Job and web container security differ")
    check(job["spec"]["backoffLimit"] == 0 and pod["restartPolicy"] == "Never",
          "Job must have one attempt")

    # All endpoints belong to the fixture. The isolated network has no egress.
    env.update(
        DATABASE_URL=f"postgres://openproject:fixture-only@{DB}:5432/openproject",
        SECRET_KEY_BASE=secrets.token_hex(64),
        OPENPROJECT_HOST__NAME="127.0.0.1:8080",
        OPENPROJECT_HTTPS="false",
        OPENPROJECT_HSTS="false",
        OPENPROJECT_CACHE__MEMCACHE__SERVER=f"{CACHE}:11211",
        OPENPROJECT_AUTH__SOURCE__SSO_LOGOUT__URL="",
        OPENPROJECT_WEB__WORKERS="1",
        OPENPROJECT_SEED__ADMIN__USER__PASSWORD="Fixture-Only-1%",
    )

    options = [
        "--network", NETWORK, "--user", "1000:1000", "--cpus", "2", "--memory", "2g",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
        "--workdir", app["workingDir"], "--entrypoint", app["command"][0],
    ]

    def app_run(command, *, label, extra_env=None, extra_options=(), expected=0):
        settings = {**env, **(extra_env or {})}
        exported = [item for key in settings for item in ("--env", key)]
        return docker(
            "run", *options, *extra_options, *exported, image, *command,
            env=settings, label=label, expected=expected,
        )

    def provision(token, verdict, *, dry_run=False, extra_env=None, expected=0):
        container = dry_app if dry_run else app
        settings = {entry["name"]: entry["value"] for entry in container["env"]
                    if entry["name"] in {"DRY_RUN", "EXPECTED_ROLE_NAMES"}}
        settings.update({"OPENPROJECT_API_TOKEN": token, **(extra_env or {})})
        result = app_run(
            container["command"][1:], label=verdict, extra_env=settings, expected=None,
            extra_options=(
                # mode=0777: a Kubernetes emptyDir has no sticky bit, and Ruby refuses that.
                "--rm", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m,mode=0777",
                # Docker otherwise makes the image-declared volume writable.
                "--tmpfs", "/var/openproject/assets:ro,nosuid,nodev,size=1m",
                "--volume", f"{render / 'provision.rb'}:/provision/provision.rb:ro",
            ),
        )
        check(result.returncode == expected and result.stdout.startswith(verdict),
              f"{verdict} did not occur (exit {result.returncode}, expected {expected})")
        check(not result.stderr, "Job emitted unsanitized stderr")
        return result.stdout

    docker("network", "create", "--internal", NETWORK, label="create isolated network")
    docker(
        "run", "-d", "--name", DB, "--network", NETWORK, "--cpus", "1", "--memory", "512m",
        "--env", "POSTGRES_USER=openproject", "--env", "POSTGRES_DB=openproject",
        "--env", "POSTGRES_PASSWORD=fixture-only", POSTGRES, label="start Postgres 17",
    )
    docker(
        "run", "-d", "--name", CACHE, "--network", NETWORK, "--memory", "128m",
        cache["repository"] + ":" + cache["tag"], label="start cache",
    )
    wait_for("Postgres health", "exec", DB, "pg_isready", "-h", "127.0.0.1", "-U", "openproject")

    app_run(["/app/docker/prod/seeder"], label="seed OpenProject", extra_options=("--rm",))
    fixture = Path(__file__).with_name("fixture.rb").resolve()
    work_model = fixture.parents[2] / "openproject" / "work-model.json"
    app_run(
        ["-ec", "bundle exec rails runner /fixture.rb"],
        label="create private projects and reference account",
        extra_options=(
            "--rm",
            "--volume", f"{fixture}:/fixture.rb:ro",
            "--volume", f"{work_model}:/work-model.json:ro",
        ),
        extra_env={"FIXTURE_AGENT_TOKEN": AGENT_TOKEN},
    )
    project_id = sql("SELECT id FROM projects WHERE identifier = 'haynes-engineering';")
    other_id = sql("SELECT id FROM projects WHERE identifier = 'hidden-fixture';")
    type_id = sql(f"SELECT type_id FROM project_types WHERE project_id = {int(project_id)};")
    items = f"/api/v3/projects/{int(project_id)}/work_packages"

    app_run(["/app/docker/prod/web"], label="start web", extra_options=("-d", "--name", WEB))
    wait_for("OpenProject health", "exec", WEB, "curl", "--fail", "--silent",
             "http://127.0.0.1:8080/health_checks/web")

    def who(token, login):
        _, user = api(token, "GET", "/api/v3/users/me")
        check(user["login"] == login, "API self identity differs")
        return user["_links"]["self"]["href"]

    def create_item(token, subject, author):
        _, item = api(token, "POST", f"{items}?notify=false", statuses=(201,), body={
            "subject": subject, "_links": {"type": {"href": f"/api/v3/types/{int(type_id)}"}},
        })
        check(item["_links"]["author"]["href"] == author, "work package author differs")
        return item["id"]

    before = snapshot()
    dry_verdict = provision(DUET_TOKEN, "dry run rolled back", dry_run=True)
    expected_roles = re.search(r"roles=1 (\[.*\]) api_tokens=1", dry_verdict)
    check(expected_roles is not None and json.loads(expected_roles[1]) == ["Board writer"],
          "dry run did not print the reference role names")
    real_env = {"EXPECTED_ROLE_NAMES": expected_roles[1]}
    check(snapshot() == before, "dry run changed database rows")
    print(f"Dry run printed the reference roles and preserved all rows: {counts(before)}")

    def refusal(token, verdict, *, extra_env=None):
        before = snapshot()
        provision(token, verdict, extra_env={**real_env, **(extra_env or {})}, expected=1)
        check(snapshot() == before, "refused run changed database rows")

    refusal(DUET_TOKEN, "Refused: reference role names differ", extra_env={"EXPECTED_ROLE_NAMES": "[]"})
    refusal(DUET_TOKEN, "Refused: expected role names must be a JSON array of strings",
            extra_env={"EXPECTED_ROLE_NAMES": "invalid JSON"})
    sql("UPDATE roles SET name = 'Renamed board writer' WHERE name = 'Board writer';")
    refusal(DUET_TOKEN, "Refused: reference role names differ")
    sql("UPDATE roles SET name = 'Board writer' WHERE name = 'Renamed board writer';")

    sql("CREATE TABLE fixture_pepper AS SELECT * FROM settings WHERE name = 'hashed_token_pepper';"
        "DELETE FROM settings WHERE name = 'hashed_token_pepper';")
    refusal(DUET_TOKEN, "Refused: expected exactly one hashed_token_pepper row")
    copy_pepper = "INSERT INTO settings (name, value) SELECT name, value FROM fixture_pepper;"
    sql(copy_pepper + copy_pepper)
    refusal(DUET_TOKEN, "Refused: expected exactly one hashed_token_pepper row")
    sql("DELETE FROM settings WHERE name = 'hashed_token_pepper';" + copy_pepper + "DROP TABLE fixture_pepper;")

    for provider in ("PluginAuthProvider", "OpenIDConnect::Provider", "Saml::Provider"):
        slug = "fixture-" + provider.replace("::", "-").lower()
        sql(f"INSERT INTO auth_providers (type, display_name, slug, available, creator_id, created_at, updated_at) "
            f"SELECT '{provider}', '{slug}', '{slug}', true, id, now(), now() "
            "FROM users WHERE login = 'openproject-agent';")
        refusal(DUET_TOKEN, "Refused: active OmniAuth, OIDC or SAML provider")
        sql(f"UPDATE auth_providers SET available = false WHERE slug = '{slug}';")
    print("Role drift, missing or duplicate pepper, and each active provider were refused without row changes.")

    agent = who(AGENT_TOKEN, "openproject-agent")
    example = create_item(AGENT_TOKEN, "Reference fixture", agent)
    before = snapshot()
    provision(DUET_TOKEN, "created API token", extra_env=real_env)
    after = snapshot()
    expected = counts(before)
    for table in ("users", "members", "member_roles", "tokens"):
        expected[table] += 1
    check(counts(after) == expected, "real run changed unexpected row counts")
    check(after["settings"] == before["settings"], "real run changed site settings")
    account = next(user for user in after["users"] if user["login"] == "claude-duet")
    check(account["status"] == 1 and account["admin"] is False, "account is not active non-admin")
    check(sql(f"SELECT count(*) FROM user_passwords WHERE user_id = {int(account['id'])};") == "0",
          "account has a local password")

    duet = who(DUET_TOKEN, "claude-duet")
    _, listing = api(DUET_TOKEN, "GET", items)
    check(any(item["id"] == example for item in listing["_embedded"]["elements"]),
          "reference work package missing from listing")
    item_id = create_item(DUET_TOKEN, "Duet fixture", duet)
    item = f"/api/v3/work_packages/{int(item_id)}"
    _, comment = api(DUET_TOKEN, "POST", f"{item}/activities?notify=false", statuses=(201,), body={
        "comment": {"raw": "Duet fixture comment"},
    })
    check(comment["_links"]["user"]["href"] == duet, "comment author differs")
    check(comment["comment"]["raw"] == "Duet fixture comment", "comment content differs")

    def rights(token):
        return [
            api(token, "GET", "/api/v3/users", statuses=(403, 404))[0],
            api(token, "DELETE", item, statuses=(403, 404))[0],
            api(token, "GET", f"/api/v3/projects/{int(other_id)}", statuses=(404,))[0],
        ]

    check(rights(DUET_TOKEN) == rights(AGENT_TOKEN), "reference and Duet denials differ")
    print("HTTP confirmed Duet identity, work package read/create, comment authorship and three denials.")

    before = snapshot()
    provision(DUET_TOKEN, "unchanged", extra_env=real_env)
    check(snapshot() == before, "same-token run changed database rows")
    provision(NEXT_TOKEN, "rotated API token", extra_env=real_env)
    after = snapshot()
    check(counts(after) == counts(before), "rotation changed row counts")
    api(DUET_TOKEN, "GET", "/api/v3/users/me", statuses=(401,))
    check(who(NEXT_TOKEN, "claude-duet") == duet, "replacement token changed identity")
    print("Same-token run preserved all rows. Rotation retired the old token.")

    refusal(INVALID_TOKEN, "Refused: invalid API token format",
            extra_env={"DATABASE_URL": "postgres://unreachable.invalid/unused"})
    refusal(AGENT_TOKEN, "Refused: API token already belongs to another account")
    sql("UPDATE projects SET identifier = 'missing-fixture' WHERE identifier = 'haynes-engineering';")
    refusal(NEXT_TOKEN, "Refused: project missing or inactive")
    sql("UPDATE projects SET identifier = 'haynes-engineering' WHERE identifier = 'missing-fixture';")
    sql("UPDATE users SET admin = true WHERE login = 'claude-duet';")
    refusal(NEXT_TOKEN, "Refused: existing account differs")
    sql("UPDATE users SET admin = false WHERE login = 'claude-duet';")
    extra_member = int(sql(
        f"INSERT INTO members (user_id, project_id) VALUES ({int(account['id'])}, {int(other_id)}) RETURNING id;"
    ))
    sql(f"INSERT INTO member_roles (member_id, role_id) SELECT {extra_member}, id FROM roles WHERE name = 'Board writer';")
    refusal(NEXT_TOKEN, "Refused: existing account differs")
    sql(f"DELETE FROM member_roles WHERE member_id = {extra_member}; DELETE FROM members WHERE id = {extra_member};")
    print("Wrong format, foreign token, missing project, admin and extra membership each preserved all rows.")

    check(who(AGENT_TOKEN, "openproject-agent") == agent, "reference identity changed")
    api(AGENT_TOKEN, "GET", items)
    create_item(AGENT_TOKEN, "Reference still writes", agent)
    check(rights(AGENT_TOKEN) == rights(NEXT_TOKEN), "reference rights changed")
    docker("logs", WEB, label="inspect OpenProject log")
    docker("logs", DB, label="inspect Postgres log")
    docker("logs", CACHE, label="inspect cache log")
    print("Reference token and rights still work. No token appeared in captured output or service logs.")


if __name__ == "__main__":
    try:
        fixture_and_proof(Path(sys.argv[1]).resolve())
    except Failure as error:
        sys.exit(str(error))
    finally:
        # These resources belong to the disposable GitHub runner only.
        docker("rm", "-f", "-v", WEB, CACHE, DB, label="remove fixtures", expected=None)
        docker("network", "rm", NETWORK, label="remove fixture network", expected=None)
