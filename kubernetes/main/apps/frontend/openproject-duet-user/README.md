# One-time OpenProject user setup

The Job gives the `claude-duet` account the reference user's current project
roles in `haynes-engineering`. It uses a reserved email domain and creates no
password. The API records the username as `claude-duet` and uses the site's
display name format for Claude Duet.

1. Have the approved operator prepare the `claude-duet` 1Password item. The
   `OPENPROJECT_API_TOKEN` field must have `opapi-` followed by 64 lowercase
   hexadecimal characters. The Job reads it through External Secrets.
2. In a reviewed activation PR, add `./openproject-duet-user/ks.yaml` to
   `frontend/kustomization.yaml`. Check the Job's verdict. The default
   `DRY_RUN=true` rolls the transaction back.
3. Remove the entry and let Flux prune the completed Job. Re-add the entry with
   `DRY_RUN=false` in a reviewed PR to run the real transaction.
4. Check the Job verdict and the front door's API identity. Remove the parent
   entry and the one-time manifests after use. Flux prunes the Job, ConfigMap
   and ExternalSecret. The OpenProject account and token remain.
