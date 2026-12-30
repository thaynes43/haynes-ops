"""Scrub Python log records at the shared formatter boundary."""

import json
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
    "password_confirmation", "password_hash", "session_key", "code_verifier", "code_challenge",
}
# The one fixed message of Authentik 2026.8.5 that reads like a credential assignment.
FIXED_EVENTS = ("Invalid code: invalid client or code has expired",)
SAFE_CODES = {"status_code", "error_code", "error_codes", "reason_code", "sqlstate_code"}
CREDENTIAL_SUFFIXES = {
    "code", "codes", "key", "keys", "password", "passwords", "secret", "secrets", "token",
    "tokens", "passphrase",
}
TRACE_FIELDS = {"exc_info", "exc_value", "locals", "syntax_error", "stack", "stack_info", "traceback"}

# Include signed and encrypted compact JWTs. Mask PEM through its end marker or
# the end of the field if the logged PEM was truncated.
JWT = re.compile(r"(?<![\w-])eyJ[A-Za-z0-9_-]*\.(?:[A-Za-z0-9_-]*\.){1,3}[A-Za-z0-9_-]*(?![\w-])")
PEM = re.compile(r"-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|\Z)")
AUTH = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}", re.IGNORECASE)
ASSIGNMENT = re.compile(r"""(?P<name>[A-Za-z_][\w.-]*)["']?\s*[:=]\s*""")
ASSIGNED_VALUE = re.compile(
    r""""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:(?i:Basic|Bearer)\s+)?[^\s,;&}\]]+"""
)
URL = re.compile(r"""(?:(?:https?:)?//|(?<![\w:/])/(?!/))[^\s<>"'`]*""", re.IGNORECASE)
URL_CREDENTIAL_PATH = re.compile(r"(/recovery/use-token/)[^/]+", re.IGNORECASE)
USERINFO = re.compile(r"^((?:https?:)?//)[^/]*@", re.IGNORECASE)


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


def scrub_assignments(text):
    parts = []
    start = 0
    for assignment in ASSIGNMENT.finditer(text):
        if assignment.start() < start or not is_credential(assignment["name"]):
            continue
        value = ASSIGNED_VALUE.match(text, assignment.end())
        if value:
            parts.extend((text[start:assignment.end()], REDACTED))
            start = value.end()
    parts.append(text[start:])
    return "".join(parts)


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
    return scrub_assignments(value)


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
            if child is None or isinstance(child, bool):
                result[scrub_text(name)] = child
            elif is_credential(name) or field_name(name) in TRACE_FIELDS:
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
    try:
        cleaned = scrub_value(event_dict, depth=32)
        if event_dict.get("event") in FIXED_EVENTS:
            cleaned["event"] = event_dict["event"]
        # Use rendered exception text only to remove any copy from the event message.
        event = cleaned.get("event")
        exception = event_dict.get("exception")
        if isinstance(event, str) and isinstance(exception, list):
            for entry in exception:
                message = entry.get("exc_value") if isinstance(entry, Mapping) else None
                if isinstance(message, str) and message:
                    event = event.replace(scrub_text(message), REDACTED)
            cleaned["event"] = event
        return cleaned
    except Exception:
        # logging's handleError can dump the original record if a processor raises.
        return {"event": "Log record could not be sanitized", "level": "error"}


def format_console_exception(_logger, _method, event_dict):
    """ConsoleRenderer expects a string, unlike JSONRenderer."""
    event_dict.pop("exc_info", None)
    exception = event_dict.get("exception")
    if exception is not None and not isinstance(exception, str):
        event_dict["exception"] = json.dumps(exception, sort_keys=True)
    return event_dict
