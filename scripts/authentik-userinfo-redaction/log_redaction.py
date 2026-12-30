"""Scrub Python log records at the shared formatter boundary."""

import re
from collections.abc import Mapping
from datetime import date, datetime, time, timedelta
from pathlib import PurePath
from urllib.parse import unquote
from uuid import UUID

REDACTED = "[redacted]"

# Normalize header names, camelCase, and the spelling used in Python kwargs.
CAMEL_CASE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
SEPARATORS = re.compile(r"[^a-z0-9]+")
CREDENTIAL_FIELDS = {
    "assertion", "authorization", "cookie", "cookies", "credentials", "dpop", "dpop_proof",
    "itoken", "invitation", "jwt", "key_data", "nonce", "otp", "passphrase", "pin",
    "proxy_authorization", "saml_response", "set_cookie", "signature", "sessionid",
    "password_confirmation", "session_key", "code_verifier", "code_challenge",
}
SAFE_CODES = {"status_code", "error_code", "reason_code", "sqlstate_code"}
CREDENTIAL_SUFFIXES = {"code", "key", "password", "secret", "token", "passphrase"}
TRACE_FIELDS = {"exc_value", "locals", "syntax_error", "stack", "traceback"}

# Include signed and encrypted compact JWTs. Mask PEM through its end marker or
# the end of the field if the logged PEM was truncated.
JWT = re.compile(r"(?<![\w-])eyJ[A-Za-z0-9_-]*\.(?:[A-Za-z0-9_-]*\.){1,3}[A-Za-z0-9_-]*(?![\w-])")
PEM = re.compile(r"-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|\Z)")
AUTH = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
ASSIGNMENT = re.compile(
    r"""(?P<name>[A-Za-z_][\w.-]*)(?P<separator>["']?\s*[:=]\s*)"""
    r"""(?P<value>"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}\]]+)"""
)
URL = re.compile(r"""(?:https?://|(?<![\w:/])/(?!/))[^\s<>"'`]*""", re.IGNORECASE)
URL_CREDENTIAL_PATH = re.compile(r"(/recovery/use-token/)[^/]+", re.IGNORECASE)
USERINFO = re.compile(r"^(https?://)[^/]*@", re.IGNORECASE)


def field_name(name):
    return SEPARATORS.sub("_", CAMEL_CASE.sub("_", name).lower()).strip("_")


def is_credential(name):
    name = field_name(name)
    if name in SAFE_CODES:
        return False
    return name in CREDENTIAL_FIELDS or name.rsplit("_", 1)[-1] in CREDENTIAL_SUFFIXES


def scrub_url(match):
    address = match[0].split("?", 1)[0].split("#", 1)[0]
    # Split before decoding so an encoded separator cannot expose a credential
    # in a query or in a path segment. Recheck encoded paths below.
    address = USERINFO.sub(r"\1" + REDACTED + "@", address)
    address = URL_CREDENTIAL_PATH.sub(r"\1" + REDACTED, address)
    decoded = unquote(address)
    if decoded != address and URL_CREDENTIAL_PATH.search(decoded):
        return URL_CREDENTIAL_PATH.sub(r"\1" + REDACTED, decoded)
    return address


def scrub_assignment(match):
    if is_credential(match["name"]):
        return match["name"] + match["separator"] + REDACTED
    return match[0]


def scrub_text(value):
    # Catch percent-escaped shapes without decoding ordinary log text, since
    # decoding can change how existing searches and path comparisons behave.
    decoded = unquote(value)
    if decoded != value and (PEM.search(decoded) or JWT.search(decoded) or AUTH.search(decoded)):
        value = decoded
    value = PEM.sub(REDACTED, value)
    value = JWT.sub(REDACTED, value)
    value = AUTH.sub(r"\1 " + REDACTED, value)
    value = URL.sub(scrub_url, value)
    return ASSIGNMENT.sub(scrub_assignment, value)


def scrub_value(value, depth):
    if depth == 0:
        return REDACTED
    if isinstance(value, str):
        return scrub_text(value)
    if isinstance(value, bytes):
        return scrub_text(value.decode("utf-8", errors="replace"))
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, (UUID, PurePath, date, datetime, time, timedelta)):
        return scrub_text(str(value))
    if isinstance(value, BaseException):
        return {"exc_type": type(value).__name__}
    if isinstance(value, Mapping):
        result = {}
        for name, child in value.items():
            if not isinstance(name, str):
                continue
            if is_credential(name) or field_name(name) in TRACE_FIELDS:
                result[scrub_text(name)] = REDACTED
            else:
                result[scrub_text(name)] = scrub_value(child, depth - 1)
        return result
    if isinstance(value, (list, tuple, set, frozenset)):
        return [scrub_value(child, depth - 1) for child in value]
    # A repr or __structlog__ can contain a request body, credentials, or locals.
    return REDACTED


def redact_log(_logger, _method, event_dict):
    """Return a fresh record immediately before the console or JSON renderer."""
    cleaned = scrub_value(event_dict, depth=32)
    # An exception may also have been interpolated into a stdlib message.
    # Use the original rendered exception text only to remove it from that message.
    event = cleaned.get("event")
    exception = event_dict.get("exception")
    if isinstance(event, str) and isinstance(exception, list):
        for entry in exception:
            message = entry.get("exc_value") if isinstance(entry, Mapping) else None
            if isinstance(message, str) and message:
                event = event.replace(scrub_text(message), REDACTED)
        cleaned["event"] = event
    return cleaned
