#!/usr/bin/env python3
"""Exercise the installed Authentik Python code against disposable PostgreSQL."""

from base64 import b64encode
from contextlib import redirect_stderr
from datetime import timedelta
from io import StringIO
import logging
import logging.config
import subprocess
import sys
from uuid import UUID

REFRESH = "op1613-synthetic-opaque-refresh-marker"
CODE = "op1613-synthetic-opaque-issued-code"
MISSING_CODE = "op1613-synthetic-opaque-missing-code"
RECOVERY = "op1613-synthetic-opaque-recovery-marker"
EXCEPTION = "op1613-synthetic-opaque-exception-marker"
NESTED = "op1613-synthetic-opaque-nested-marker"
STD_EXCEPTION = "op1613-synthetic-opaque-stdlib-exception"
JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJPUDE2MTMifQ.throwaway"
INVITATION = "c536a129-5fc8-4245-89d5-a78812ff7065"
ENCODED_INVITATION = "".join(f"%{ord(char):02X}" for char in INVITATION)
REQUEST_ID = "op1613-ordinary-request"
CLIENT_SECRETS = ("op1613-synthetic-issuer-client-secret-mark", "op1613-synthetic-other-client-secret-mark")
REDIRECT = "https://callback.example.invalid/auth"
CONSTRAINT = "op1613_disposable_no_key"
CERT_FAILURE = "Disposable certificate discovery failed"
PG_CONTROL = "op1613_non_authentik_error"
PG_OPERATIONAL = "op1613_authentik_operational"
TERSE_CONSTRAINT = "op1613_terse_detail_control"
TERSE_MARKER = "op1613-disposable-csv-row-marker"


class ProofError(Exception):
    """The message is a fixed label safe to print on failure."""


def require(condition, label):
    if not condition:
        raise ProofError(label)


def exchange(client, provider, data, *, basic=False):
    params = dict(data)
    headers = {}
    if basic:
        credential = f"{provider.client_id}:{provider.client_secret}".encode()
        headers["HTTP_AUTHORIZATION"] = "Basic " + b64encode(credential).decode()
    else:
        params.update(client_id=provider.client_id, client_secret=provider.client_secret)
    return client.post("/application/o/token/", params, **headers)


def rejected(response, label):
    require(response.status_code == 400 and response.json().get("error") == "invalid_grant", label)


def exercise_http():
    from django.http import HttpResponse
    from django.test import Client, RequestFactory
    from django.utils.timezone import now

    from authentik.core.models import Application, User
    from authentik.flows.models import Flow, FlowDesignation
    from authentik.providers.oauth2.models import (
        AuthorizationCode, GrantType, OAuth2Provider, RedirectURI, RedirectURIMatchingMode,
        RefreshToken, ScopeMapping,
    )
    from authentik.root.middleware import LoggingMiddleware
    from authentik.stages.invitation.models import Invitation

    flow = Flow.objects.create(
        name="OP1613 fixture", title="OP1613 fixture", slug="op1613-fixture",
        designation=FlowDesignation.AUTHORIZATION,
    )
    scope = ScopeMapping.objects.create(
        name="OP1613 offline access", scope_name="offline_access", expression="return {}",
    )
    issuer, other = [
        OAuth2Provider.objects.create(
            name=f"OP1613 {label}", client_id=f"op1613-{label}", client_secret=secret,
            authorization_flow=flow, invalidation_flow=flow, include_claims_in_id_token=False,
            grant_types=[GrantType.AUTHORIZATION_CODE, GrantType.REFRESH_TOKEN],
            redirect_uris=[RedirectURI(RedirectURIMatchingMode.STRICT, REDIRECT)],
        )
        for label, secret in zip(("issuer", "other"), CLIENT_SECRETS, strict=True)
    ]
    for provider in (issuer, other):
        provider.property_mappings.add(scope)
        Application.objects.create(name=provider.name, slug=provider.client_id, provider=provider)

    user = User.objects.create(username="op1613-user", name="OP1613 user", is_active=True)
    code = AuthorizationCode(
        code=CODE, user=user, provider=issuer, auth_time=now(), expires=now() + timedelta(minutes=5),
    )
    code.scope = ["offline_access"]
    code.save()
    client = Client(HTTP_HOST="localhost")
    params = {"grant_type": "authorization_code", "code": CODE, "redirect_uri": REDIRECT}
    rejected(exchange(client, other, params, basic=True), "wrong app code refusal")
    issued = exchange(client, issuer, params)
    require(issued.status_code == 200, "code accepted at issuer")
    result = issued.json()
    require(bool(result.get("access_token") and result.get("refresh_token")), "issuer returned grants")
    # Substitute an observable synthetic marker on the actual newly issued grant.
    updated = RefreshToken.objects.filter(provider=issuer, token=result["refresh_token"]).update(
        token=REFRESH,
    )
    require(updated == 1, "refresh grant seeded")
    params = {"grant_type": "refresh_token", "refresh_token": REFRESH}
    rejected(exchange(client, other, params), "wrong app refresh refusal")
    refreshed = exchange(client, issuer, params, basic=True)
    require(refreshed.status_code == 200 and bool(refreshed.json().get("access_token")), "refresh accepted at issuer")
    rejected(exchange(client, issuer, {
        "grant_type": "authorization_code", "code": MISSING_CODE, "redirect_uri": REDIRECT,
    }), "missing code refusal")

    invite = Invitation.objects.create(
        invite_uuid=UUID(INVITATION), name="op1613-invite", flow=flow, created_by=user,
        expires=now() + timedelta(minutes=5),
    )
    invitation = client.get(f"/if/flow/{flow.slug}/?itoken={ENCODED_INVITATION}")
    require(invitation.status_code == 200, "invitation URL rendered")
    require(Invitation.objects.filter(pk=invite.pk).exists(), "invitation remains usable")

    factory = RequestFactory()
    middleware = LoggingMiddleware(lambda _request: HttpResponse(status=204))
    middleware(factory.get(f"/recovery/use-token/{RECOVERY}/"))
    ordinary = factory.get("/application/o/op1613-issuer/jwks/")
    ordinary.request_id = REQUEST_ID
    middleware(ordinary)


def exercise_certificate_and_exceptions():
    from types import SimpleNamespace
    from unittest.mock import patch

    from django.db import IntegrityError, connection
    from psycopg.errors import CheckViolation
    from structlog import get_logger

    from authentik.crypto.models import CertificateKeyPair
    from authentik.crypto.tasks import CurrentTask, certificate_discovery
    from authentik.lib.config import CONFIG

    # CHECK supplies a DETAIL with the candidate row as well as a STATEMENT.
    # Use the real discovery actor body and ORM. Stub only task-envelope metadata.
    table = connection.ops.quote_name(CertificateKeyPair._meta.db_table)
    with connection.cursor() as cursor:
        cursor.execute(
            f"ALTER TABLE {table} ADD CONSTRAINT {CONSTRAINT} CHECK (key_data = '') NOT VALID"
        )
    CONFIG.set("cert_discovery_dir", "/proof-certs")
    log = get_logger("op1613.worker")
    try:
        with patch.object(CurrentTask, "get_task", return_value=SimpleNamespace(info=lambda _: None)):
            certificate_discovery.fn()
    except IntegrityError as exc:
        cause = exc.__cause__
        require(
            isinstance(cause, CheckViolation) and cause.diag.constraint_name == CONSTRAINT,
            "certificate discovery reached expected database constraint",
        )
        log.exception(CERT_FAILURE, reason="check_violation")
    else:
        raise ProofError("discovery unexpectedly succeeded")
    require(not CertificateKeyPair.objects.filter(name="op1613-discovery").exists(), "key import was rolled back")

    try:
        raise ValueError(EXCEPTION)
    except ValueError:
        log.exception("Disposable structured exception", reason="fixture_error")
    try:
        raise ValueError(STD_EXCEPTION)
    except ValueError as exc:
        logging.getLogger("op1613.foreign").exception("Disposable stdlib exception: %s", exc)
    log.warning(
        "Disposable nested values",
        payload={"items": [{"clientSecret": NESTED}, {"contents": JWT}]},
    )


def exercise_console(phase):
    from structlog import get_logger

    from authentik.lib.logging import get_logger_config

    capture = StringIO()
    with redirect_stderr(capture):
        config = get_logger_config()
        config["handlers"]["console"]["formatter"] = "console"
        logging.config.dictConfig(config)
        try:
            raise ValueError(STD_EXCEPTION)
        except ValueError as exc:
            logging.getLogger("op1613.console").exception("Disposable console exception: %s", exc)
            if phase == "candidate":
                get_logger("op1613.console").exception("Disposable console structured exception")
    output = capture.getvalue()
    require("Disposable console exception" in output and "ValueError" in output, "console exception retained")
    require((STD_EXCEPTION in output) == (phase == "baseline"), "console exception credential visibility")
    if phase == "candidate":
        require("Disposable console structured exception" in output, "structured console exception retained")
        require("--- Logging error ---" not in output, "console formatter succeeded")
    print("OP1613 console exception control passed")
    logging.config.dictConfig(get_logger_config())


def main():
    phase = "bootstrap"
    try:
        sys.path.insert(0, "/")
        import django
        from django.db import connection

        from authentik.lib.logging import get_logger_config, structlog_configure

        structlog_configure()
        # The image's own start-up step. Django's migrations alone miss the system tables
        # that Authentik's settings read.
        migrated = subprocess.run([sys.executable, "-m", "lifecycle.migrate"], cwd="/", check=False)
        require(migrated.returncode == 0, "database preparation")
        django.setup()
        logging.config.dictConfig(get_logger_config())

        phase = "role-settings"
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT current_user, current_database(), current_setting('log_min_messages'), "
                "current_setting('log_min_error_statement'), current_setting('log_error_verbosity')"
            )
            expected = ("log", "panic", "default") if sys.argv[1] == "candidate" else ("warning", "error", "default")
            require(cursor.fetchone() == ("authentik", "authentik", *expected), phase)
            cursor.execute(f"DO $$ BEGIN RAISE LOG '{PG_OPERATIONAL}'; END $$;")

        phase = "http"
        exercise_http()
        phase = "certificate-and-exceptions"
        exercise_certificate_and_exceptions()
        phase = "console"
        exercise_console(sys.argv[1])
    except Exception as exc:
        # CI captures the two potential log sinks separately. Diagnostics here
        # cannot include a repr, a traceback, a response body, or a log line.
        label = str(exc) if isinstance(exc, ProofError) else type(exc).__name__
        print(f"OP1613 proof failed in {phase}: {label}", file=sys.stderr, flush=True)
        return 1
    print("OP1613 proof exercised 12 HTTP and worker cases", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
