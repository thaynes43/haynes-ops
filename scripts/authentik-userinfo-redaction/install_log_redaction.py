"""Install the pinned Python formatter overlay on Authentik 2026.8.5."""

import hashlib
import os
import stat
from pathlib import Path

LOGGING = "authentik/lib/logging.py"
REDACTOR = "authentik/lib/log_redaction.py"
SOURCE_SHA = "1446435a728e92913fbb409910f65890aad6967a9874363c9aece3a37096eb20"
PATCHED_SHA = "3b1828c22b7c4f8c21a480204b5fb308afc9f35d077731140315e4501d47beb0"
REDACTOR_SHA = "3a2da4b21fc5e3f65b421bbe04664d853ddcef32a13379ce38d9d9112f730b30"


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise SystemExit("expected exactly one formatter patch anchor")
    return source.replace(old, new, 1)


def patch_logging(source):
    if hashlib.sha256(source).hexdigest() != SOURCE_SHA:
        raise SystemExit("base logging.py hash mismatch")
    code = replace_once(
        source.decode(),
        "from authentik.lib.config import CONFIG\n",
        "from authentik.lib.config import CONFIG\n"
        "from authentik.lib.log_redaction import format_console_exception, redact_log\n",
    )
    code = replace_once(
        code,
        "    global_level = get_log_level()\n",
        """    global_level = get_log_level()
    # Both structured and foreign stdlib records pass here after exception
    # formatting. Drop ProcessorFormatter's original, unsanitized LogRecord.
    before_render = [structlog.stdlib.ProcessorFormatter.remove_processors_meta, redact_log]
    foreign_chain = LOG_PRE_CHAIN + [
        structlog.processors.ExceptionRenderer(
            structlog.tracebacks.ExceptionDictTransformer(show_locals=False)
        ),
    ]
""",
    )
    code = replace_once(
        code,
        """                "processor": structlog.processors.JSONRenderer(sort_keys=True),
                "foreign_pre_chain": LOG_PRE_CHAIN
                + [
                    structlog.processors.ExceptionRenderer(
                        structlog.tracebacks.ExceptionDictTransformer(
                            show_locals=CONFIG.get_bool("debug")
                        )
                    ),
                ],""",
        """                "processors": before_render + [structlog.processors.JSONRenderer(sort_keys=True)],
                "foreign_pre_chain": foreign_chain,""",
    )
    code = replace_once(
        code,
        """                "processor": structlog.dev.ConsoleRenderer(colors=debug),
                "foreign_pre_chain": LOG_PRE_CHAIN,""",
        """                "processors": before_render + [
                    format_console_exception,
                    structlog.dev.ConsoleRenderer(colors=debug),
                ],
                "foreign_pre_chain": foreign_chain,""",
    )
    code = replace_once(code, 'show_locals=CONFIG.get_bool("debug")', "show_locals=False")
    return code.encode()


def install(root, module_source):
    logging_path = root / LOGGING
    module_path = root / REDACTOR
    if module_path.exists():
        raise SystemExit("redactor path already exists in the base")
    logging_bytes = patch_logging(logging_path.read_bytes())
    module_bytes = module_source.read_bytes()
    if hashlib.sha256(logging_bytes).hexdigest() != PATCHED_SHA:
        raise SystemExit("patched logging.py hash mismatch")
    if hashlib.sha256(module_bytes).hexdigest() != REDACTOR_SHA:
        raise SystemExit("redactor module hash mismatch")
    source_stat = logging_path.stat()
    for path, data in ((logging_path, logging_bytes), (module_path, module_bytes)):
        path.write_bytes(data)
        os.chmod(path, stat.S_IMODE(source_stat.st_mode))
        os.chown(path, source_stat.st_uid, source_stat.st_gid)


if __name__ == "__main__":
    install(Path("/"), Path("/wheel/log_redaction.py"))
