# OP1613 · Authentik log credentials

Scope is Authentik 2026.8.5 at source commit `4ec0d19b98da3c329781894cd550da95d3033954`. Server and worker run at info after #5700. The source findings apply independently of whether any credential was logged in production.

| Finding | Change | Residual |
| --- | --- | --- |
| Code and refresh-token warnings | Scrub the credential fields in the shared Python formatter. Prove wrong-app refusal and successful redemption at the issuing app. The wrong-app code warning already omits its value. Exercise the separate missing-code warning as a positive control. | Unknown opaque values in unlabelled free text can still appear. |
| Python access logs | Strip query strings and fragments. Keep the path, with the value in `/recovery/use-token/<key>/` masked. Invitation and email links place their credentials in queries. | New secret path parameters require a route rule. |
| Go router access logs | Leave the binary and its level at info in this draft. It has no per-router or query-stripping setting. | `authentik.router` emits the full request URI on the static logging subrouter. `/files/{media,reports}/…?token=…` on file storage exposes a replayable signed URL until expiry. Other static URLs retain path and query as well. |
| PostgreSQL errors | Scope server-side suppression to the Authentik login in its own database. Prove that its failed certificate discovery emits no database record or key. | FATAL and PANIC diagnostics can still carry values, particularly in CSV detail or primary text. |
| Shared proxy outposts | Change both blueprint entries from debug to info. | At info, the proxy-wide and per-app access loggers still emit full request URIs. Redirect-validation warnings can also contain URLs. Header, upstream URL and access-JWT traces are already below debug. |

## Python and observability

Use one processor immediately before rendering in `authentik/lib/logging.py` for JSON and developer-console output. This covers structlog and foreign Python stdlib records, including exceptions after rendering. Per-call removal is precise and preserves more diagnostics, but requires an exhaustive call-site inventory and updates for future logging calls. The existing three UserInfo removals stay in the image.

Mask credential-named fields including nested header or grant data, JWTs, PEM blocks and named credentials embedded in text. Do not stringify arbitrary structured objects. Retain exception class and frame file/function/line and omit exception messages, syntax details, locals and preformatted stacks. Preserve event names and reason fields where safe. HTTP records keep the method, sanitized path, numeric status, runtime and request ID. Raw stdout/stderr, external error reporting, Authentik audit events stored in the database, Go, and PostgreSQL are outside the Python formatter.

The tier-4 Loki server 5xx query still sees numeric `status`. The worker `migrat|blueprint|traceback` instruction can miss failures previously identifiable only by traceback text. Grafana panels or alerts matching query values, raw URLs, structured object representations, DB statement text, or debug counts will lose those signals. Monitor worker log counts by level, event and exception class. The outpost connection and version metrics remain available. [Tier-4 playbook](../../runbooks/tier4-component-playbooks.md)

## PostgreSQL install step

Have the DB owner confirm the Authentik database and login names, apply these role-and-database defaults, then recycle Authentik connections before importing the production key. Check the effective settings through a fresh Authentik login without querying stored values or logs. Restore the two saved role defaults if rolling back.

```sql
ALTER ROLE authentik IN DATABASE authentik SET log_min_messages = 'fatal';
ALTER ROLE authentik IN DATABASE authentik SET log_min_error_statement = 'panic';
```

`log_min_messages=fatal` is the smallest CSV-safe change for ordinary failures. Authentik loses DB-side ERROR, WARNING and LOG records from its sessions, including SQLSTATE in those records. Its database client still receives errors. `log_min_error_statement=panic` also suppresses statement text on retained FATAL records. On its own it leaves row DETAIL. `log_error_verbosity=terse` suppresses DETAIL in stderr, but PostgreSQL 16's CSV writer still emits it. Keep routine SQL and parameter logging off. A cluster-wide threshold would also remove diagnostics for Grafana, Immich and the other tenants. The role defaults take effect on fresh connections. [PostgreSQL 16 logging](https://www.postgresql.org/docs/16/runtime-config-logging.html) · [PostgreSQL 16.4 CSV writer](https://github.com/postgres/postgres/blob/REL_16_4/src/backend/utils/error/csvlog.c#L168-L203) · [Role defaults](https://www.postgresql.org/docs/16/sql-alterrole.html)

Authentik accepts Django options via `AUTHENTIK_POSTGRESQL__CONN_OPTIONS`. Server-side binding keeps bind values out of the SQL text, with error-parameter logging separately controlled by `log_parameter_max_length_on_error`. Values can still enter diagnostics through constraints, and the cursor-mode change needs compatibility testing across migrations, pooling and replicas. Keep the existing binding mode for this install. [Django binding](https://docs.djangoproject.com/en/5.2/ref/databases/#server-side-parameters-binding)

## Go controls and delivery

The server's global `AUTHENTIK_LOG_LEVEL=warning` would stop the Go router's info access messages without rebuilding Go. It also removes Python request lines and info diagnostics from server and worker and lowers verbosity for the embedded outpost. Suppressing only Loki ingestion leaves container stdout exposed. Selective source redaction at info requires an upstream Go change. [Go logger](https://github.com/goauthentik/authentik/blob/version/2026.8.5/internal/config/config.go) · [Access middleware](https://github.com/goauthentik/authentik/blob/version/2026.8.5/internal/utils/web/middleware.go)

The blueprint saves two outpost configs, queues reconciliation, and sends refresh events. The standalone processes fetch the level on refresh. A level-only edit changes neither their pod templates nor the server or worker Deployment, so no restart is expected absent concurrent drift. Debug adds configuration fetch/reconnect, provider and host matching, and OAuth dispatch messages. Info retains lifecycle, loaded applications, websocket connection and request lines. [Outpost refresh](https://github.com/goauthentik/authentik/blob/version/2026.8.5/internal/outpost/ak/api.go) · [Deployment reconciler](https://github.com/goauthentik/authentik/blob/version/2026.8.5/authentik/outposts/controllers/k8s/deployment.py)

Review the two drafts independently. OP1602 owns concurrent Authentik Secret and HelmRelease edits. Installation of this image later changes the same HelmRelease image pin and rolls server and worker. Coordinate that change and any connection recycle with OP1602 after digest and independent review. The drafts leave the image pin and Secrets outside their scope.
