# One-time OpenProject user setup

The Job gives the `claude-duet` account the reference user's current project
roles in `haynes-engineering`. It uses a reserved email domain and creates no
password. The API records the username as `claude-duet` and uses the site's
display name format for Claude Duet.

## Run it

1. In the 1Password vault **HaynesKube**, create the `claude-duet` item with
   one generated password of at least 32 random characters, not memorable
   words, in its regular password field. External Secrets derives the API token as `opapi-` followed by the
   password's SHA-256 digest in lowercase hex. Keep the password in 1Password.
2. Before each run, check that the OpenProject HelmRelease is Ready and no
   upgrade is running. Run
   `agent-run declare-activity start "Provision the OpenProject Duet user" --scope frontend,openproject`.
   Keep the activity ID.
3. In a reviewed dry-run PR, add `./openproject-duet-user/ks.yaml` to
   `frontend/kustomization.yaml`. First check that
   `kubectl -n frontend get externalsecret` shows this one as synced. A missing
   item or a short password shows only there, and the Job then ends without a
   log. Run `kubectl -n frontend logs job/openproject-duet-user-dry-run`.
   Expect one line beginning with `dry run rolled back.` and containing
   `roles=N [names]`. Check the role names against those approved for
   `openproject-agent`. Stop if the Job reports `Refused:` or `Failed:`.
   The Job requires exactly one token pepper row and no active OmniAuth, OIDC
   or SAML provider.
4. In one reviewed real-run PR, copy the printed JSON array into
   `EXPECTED_ROLE_NAMES` in `app/job.yaml`. Change `path: job-dry-run.yaml` to
   `path: job.yaml` in `app/kustomization.yaml`. Flux starts the new Job and
   prunes the dry-run Job in the same reconcile. Run
   `kubectl -n frontend logs job/openproject-duet-user`. Expect
   `created API token.` on the first run. Stop if the Job refuses, including
   when the role names changed. Verify that OpenProject returns `claude-duet`
   from `/api/v3/users/me` through the front door's board credentials.
5. In one cleanup PR, remove the parent entry and this directory. Remove
   `scripts/tests/openproject-duet-user` and the Job's filter step, filter
   output, job and aggregate `needs` entry from `flux-local.yaml`. Check that
   Flux pruned the Job, ConfigMap and ExternalSecret and that External Secrets
   removed the Job's Secret. Verify the front door still signs in. Run
   `agent-run declare-activity end <id>` for each activity you started.

## Change the password

The front door reads a new password within an hour, but the account keeps the
old token until the real Job runs again. Until then the front door cannot reach
the board. Turn Claude Duet off, change the password, bring this directory back
from Git and repeat steps 2 to 5. The Job refuses while the user is locked.

## Revoke access

An administrator locks `claude-duet` in **Administration → Users**. The token
stops working immediately. Deleting the account permanently moves its
authorship to **Deleted user**. Then rotate the generated password in the
1Password item.
