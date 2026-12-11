# n8n workflows

| Workflow | Trigger | Purpose |
|---|---|---|
| `01-generate-draft.json` | Daily 07:00 | Pick a topic → optional Ollama draft → render graphic → insert draft → Telegram approval request |
| `02-telegram-approval.json` | Telegram callback | Validate the callback hash → atomic `record_approval()` → confirm in chat |
| `03-publish.json` | Every 2 minutes | Atomically claim one approved draft → publish to LinkedIn or Facebook → settle the outcome |
| `04-reconcile-unknown.json` | Hourly | Expire stale drafts; reconcile ambiguous publications against platform state |

## Import

```bash
kubectl -n social exec deploy/social-n8n -- n8n import:workflow --separate --input=/workflows
```

Workflows import **unpublished**. n8n 2.x replaced the activate/deactivate toggle with
**Publish / Unpublish**, so use **Publish** in the UI once credentials are configured.

Running on n8n **2.49.9**. The deployment sets `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` because
these workflows read non-secret configuration from the environment - see
`docs/GITOPS-DEPLOYMENT.md`.

## Required credentials (created in the n8n UI, encrypted at rest)

| Credential name in workflows | Type | Used by |
|---|---|---|
| `social-postgres` | Postgres | all four workflows |
| `social-telegram` | Telegram API | 01, 02 |

The HTTP nodes read tokens from container environment variables (`$env.LINKEDIN_ACCESS_TOKEN`,
`$env.FACEBOOK_PAGE_ACCESS_TOKEN`, …) which come from the Kubernetes Secret. If you prefer n8n
credentials for those too, replace the `Authorization` header expression with a credential
reference — nothing else changes.

## Placeholders to replace after import

The JSON contains `REPLACE_POSTGRES_CREDENTIAL_ID` and `REPLACE_TELEGRAM_CREDENTIAL_ID`. n8n resolves
credentials by name; if the names match, the binding survives import. If your instance assigns
different ids, re-select the credential on the node in the UI (one click per node).

## Why the code nodes build SQL strings

n8n's positional query parameters cannot carry commas or quotes reliably, and post bodies contain
both. Content values are therefore escaped as SQL literals (`''` doubling) in a Code node before
being handed to the Postgres node. All values originate from this system, not from user input.