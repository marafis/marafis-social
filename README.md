# marafis-social

Social media automation for Marafis: AI-assisted drafting, branded graphics, **mandatory human
approval via Telegram**, and scheduled publishing to the Marafis LinkedIn company page and Facebook
Page through the official platform APIs.

Runs on the existing Marafis k3s cluster. No paid AI or SaaS subscription is required — drafting
degrades gracefully to templates when local Ollama is unavailable.

## Architecture

```
                 ┌─────────────────────────────┐
   schedule ────►│  n8n  (orchestration only)  │
                 └──────┬───────────┬──────────┘
                        │           │
        ┌───────────────▼──┐   ┌────▼─────────────┐
        │ renderer (SVG→PNG)│   │  PostgreSQL 16   │  ← system of record
        └───────────────┬──┘   └────▲─────────────┘
                        │           │
                 ┌──────▼───────────┴──────┐
                 │  Telegram  (approval)   │
                 └──────────┬──────────────┘
                            │  explicit approval + content hash
                 ┌──────────▼──────────────┐
                 │ LinkedIn API / Graph API│
                 └─────────────────────────┘

        Ollama (optional, local) ──► drafting assistance only
```

**Design rule: n8n orchestrates, PostgreSQL decides.** Every state transition and every
duplicate-publish guard is enforced in SQL, not in workflow memory, so a workflow re-run or a
concurrent execution cannot double-post or publish unapproved content.

## Components

| Component | Image | Purpose |
|---|---|---|
| `n8n` | `n8nio/n8n:2.49.9` (digest-pinned) | Workflow orchestration, scheduling, platform HTTP calls |
| `renderer` | `ghcr.io/marafis/marafis-social-renderer` | Deterministic branded SVG → PNG rendering |
| `postgres` | `postgres:16.4-alpine` | Drafts, approvals, publications, audit trail |
| `ollama` | `ollama/ollama` (pinned, optional) | Local LLM drafting; platform works without it |

There is **no Redis and no n8n queue mode** by design — single-node, low-resource deployment.

## Repository layout

```
db/migrations/      versioned, idempotent SQL (schema `social`)
services/renderer/  zero-runtime-dependency Node service (optional `sharp` for PNG)
n8n/workflows/      importable workflow definitions
scripts/            local validation + GitOps ConfigMap generation
docs/               runbook, secrets procedure, platform API notes
```

Kubernetes manifests deliberately live **in `marafis-infra`** (`infra/social/`), following the
existing Marafis convention that the infra repository is the GitOps control plane.

## Local development

Requirements: Node.js >= 20 and Docker (for Postgres).

```bash
cp .env.example .env          # fill in placeholders; never commit .env
docker compose up -d postgres # database only
node --test services/renderer/test/     # renderer unit tests (no deps needed)
node scripts/validate.mjs               # workflows, secrets, dockerfiles
```

The renderer runs with **zero runtime dependencies** and serves SVG. PNG rasterisation requires the
optional `sharp` dependency, which is installed inside the container image build — not locally.

```bash
cd services/renderer && npm install && npm start   # only if you need PNG locally
```

## Deployment

Manifests: `marafis-infra/infra/social/` and `marafis-infra/infra/social-ollama/`.
Argo CD Applications: `marafis-infra/infra/argocd/social-app.yaml`, `social-ollama-app.yaml`.

1. Create the database secret out-of-band (see `docs/SECRETS.md`).
2. Sync the `marafis-social` Argo CD Application.
3. Import workflows: `scripts/import-workflows.sh` (see `docs/RUNBOOK.md`).
4. Configure n8n credentials (Postgres, Telegram, LinkedIn, Facebook) in the n8n UI.

## Publishing platforms

| Platform | Automated publishing | How it works |
|---|---|---|
| **LinkedIn** (company page) | **Disabled by default** (`LINKEDIN_AUTOPUBLISH_ENABLED=false`) | Approved drafts are stored as `READY_FOR_MANUAL_PUBLICATION`; a human posts from the LinkedIn UI and confirms in Telegram. See `docs/LINKEDIN-MANUAL-PUBLISHING.md` |
| **Facebook** (Page) | Enabled | Graph API, through the publish workflow |

The official LinkedIn API adapter is fully implemented and its configuration is preserved, so
activation is a single environment change once API access is approved. While disabled, a LinkedIn
draft can never reach an API call: SQL keeps it out of the publisher queue and a workflow guard
blocks the branch, both covered by tests.

No browser automation, scraping or unofficial endpoint is used for any platform.

## Deploying

The full procedure - image pinning, secrets, sync order, health checks and rollback - is in
[`docs/GITOPS-DEPLOYMENT.md`](docs/GITOPS-DEPLOYMENT.md).

Short version: CI publishes `ghcr.io/marafis/marafis-social-renderer:sha-<commit>`, you pin it
with `node scripts/pin-renderer-image.mjs --sha <commit>`, create the `social-secrets` Secret
out of band, then let Argo CD sync `marafis-social`.

## Documentation

- `docs/RUNBOOK.md` — operations, approval debugging, stuck publications, Ollama.
- `docs/SECRETS.md` — every required secret and exactly how to create it.
- `docs/PLATFORM-API.md` — LinkedIn/Meta permissions and token lifecycle.
- `docs/PROGRESS.md` — what is verified vs. written-but-unverified.

## Security notes

- No secret is ever committed. `.env` is ignored; Kubernetes secrets are created out of band.
- Access tokens are never logged; API responses are stored with auth headers stripped.
- Approval is bound to `(draft_id, version, content_hash, image_sha256)`. Any edit after approval
  invalidates it, and the publisher re-verifies before sending.