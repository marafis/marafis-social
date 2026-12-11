# marafis-social — Instructions

`marafis-social` is an independent Marafis application: AI-assisted drafting, branded graphics,
mandatory human approval via Telegram, and scheduled publishing to the Marafis LinkedIn company
page and Facebook Page through official platform APIs. It runs on the Marafis k3s cluster.
Kubernetes manifests live in `marafis-infra` (`infra/social/`, `infra/social-ollama/`), not here.

Read `README.md` first; it carries the architecture, component table and repository layout. Then
read the relevant file under `docs/` — do not re-derive documented behaviour.

## Architecture (do not redesign without approval)

- n8n for workflow orchestration.
- Dedicated PostgreSQL database, schema `social`, the system of record. Design rule: *n8n
  orchestrates, PostgreSQL decides* — state transitions and duplicate-publish guards are enforced
  in SQL, not workflow memory.
- Telegram for mandatory human approval.
- Official APIs for supported publishing platforms.
- Optional self-hosted Ollama for AI generation; drafting degrades to templates when unavailable.
- Local branded SVG rendering (zero-runtime-dependency Node service; optional `sharp` for PNG).
- LinkedIn automated publishing remains disabled until explicitly approved and properly
  authorized. While disabled, approved LinkedIn drafts are stored as
  `READY_FOR_MANUAL_PUBLICATION`, published manually from the LinkedIn UI and confirmed in
  Telegram, with an auditable record (`docs/LINKEDIN-MANUAL-PUBLISHING.md`).

## Security invariants

- All publication requires human approval.
- Validate both the Telegram chat ID and the individual sender ID.
- Fail closed on missing or invalid authorization.
- Prevent duplicate publishing.
- Preserve `UNKNOWN` publication states when outcomes are uncertain.
- Never blindly retry uncertain publication requests.
- Separate database migration and application runtime credentials.
- Never use a PostgreSQL superuser for n8n runtime.
- Do not expose secrets through workflows unnecessarily.
- Use official platform APIs only.
- No scraping, browser automation or unofficial publishing APIs.

Approval is bound to `(draft_id, version, content_hash, image_sha256)`. Any edit after approval
invalidates it and the publisher re-verifies before sending. Do not weaken these invariants to
make a test pass.

## Publishing policy

- Do not change publishing policies or enable LinkedIn automation without explicit approval.
- Do not flip `LINKEDIN_AUTOPUBLISH_ENABLED` to `true`, and do not remove the SQL publisher-queue
  guard or the workflow branch guard, even as a temporary experiment.
- Platform permissions and token lifecycles are documented in `docs/PLATFORM-API.md`; credentials
  are documented in `docs/SECRETS.md`.

## Development and validation

Requirements: Node.js >= 20; Docker only for the local PostgreSQL container.

- Repository validation: `node scripts/validate.mjs` (workflows, secrets, Dockerfiles).
- Renderer unit tests: `node --test services/renderer/test/` (no dependencies needed).
- Workflow or migration changes: regenerate the GitOps ConfigMaps with
  `node scripts/render-migrations-configmap.mjs` and `node scripts/render-workflows-configmap.mjs`,
  then commit the output under `marafis-infra/infra/social/`.
- Targeted tests first, then broader tests when justified. Do not rerun an unchanged validator.
- Do not install dependencies, start `docker compose`, run containers or start n8n without
  explicit approval.
- Never commit `.env` or real credentials; `.env.example` holds placeholders only.

## Git and change control

These apply independently of any workspace-level instruction file.

- Inspect `git status --porcelain=v1 --branch` before modifying any file, and record the branch and
  any pre-existing uncommitted changes.
- Never work directly on `main`; a feature branch may be created only with explicit approval.
- Never commit, push, merge or delete without explicit approval; approval is per task.
- Preserve existing uncommitted changes — never revert, stash, clean or overwrite them.
- Prefer `git diff` over rereading files; keep changes small and convention-preserving.
- State prerequisites and rollback for any deployment-affecting change.

## Token and context efficiency

Apply these rules in every session:

- Read only files relevant to the task; use this file, `README.md` and `docs/` instead of rescanning
  the repository.
- Use `git diff` for work in progress, and do not reproduce whole files in responses.
- Run targeted tests first; do not rerun an unchanged validator or repeat prior context.
- Keep responses concise and evidence-based; never claim that cached tokens are free.

## Deployment

Follow `docs/GITOPS-DEPLOYMENT.md`. Short version: CI publishes
`ghcr.io/marafis/marafis-social-renderer:sha-<commit>`; pin it with
`node scripts/pin-renderer-image.mjs --sha <commit>` (or `--digest <digest>`); create the
`social-secrets` Secret out of band; let Argo CD sync the `marafis-social` Application.

- Never deploy directly and never access Kubernetes directly: no `kubectl`, kubeconfig, cluster API
  or Argo CD sync from this repository.
- Never pin a mutable tag where an immutable digest or `sha-<commit>` reference is required.
- Pushing a branch does not deploy; nothing is live until `marafis-infra` is merged and synced.
- Record prerequisites and rollback (revert the pin, re-sync) for any deployment change.
