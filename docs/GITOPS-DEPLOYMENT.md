# GitOps deployment procedure

End-to-end procedure for deploying Marafis Social through the existing Argo CD
app-of-apps. Nothing here has been executed by the author; every step is performed by you.

- **Control repository:** `marafis-infra` (Application manifests, namespace, workloads).
- **Application repository:** `marafis-social` (source, workflows, migrations, CI).
- **Nothing is deployed until you push and sync.** Argo CD never syncs these Applications by itself
  until the Application object exists in the cluster.

---

## 0. Preconditions

| Gate | How to check |
|---|---|
| `root-app` is Synced/Healthy | Argo CD UI |
| `marafis-monitoring` exists and is Healthy (optional but recommended before NII retirement) | Argo CD UI |
| `marafis-social` Application does **not** exist yet | Argo CD UI |
| Cluster has room: ~600m CPU requests, ~1.3Gi memory requests, ~15Gi disk | see §7 |
| LinkedIn automated publishing stays **disabled** | `LINKEDIN_AUTOPUBLISH_ENABLED: "false"` in the manifest |

---

## 1. Publish the renderer image, then pin it

The manifests deliberately ship with `image: ghcr.io/marafis/marafis-social-renderer:sha-REPLACE_ME`.
A placeholder is used because a floating tag (`latest`, `0.1.0`) can be re-pushed, which would let
what runs in the cluster change without a commit.

1. Push `marafis-social` to `main`. CI runs tests, validates the repository, builds the image and
   publishes:

   ```
   ghcr.io/marafis/marafis-social-renderer:sha-<full-commit-sha>   (immutable)
   ghcr.io/marafis/marafis-social-renderer:edge                    (convenience only - never deploy)
   ```

   The workflow summary shows the digest and the exact pin command.

2. In `marafis-social`, pin the reference into `marafis-infra`:

   ```bash
   # by commit tag (readable, immutable per commit)
   node scripts/pin-renderer-image.mjs --sha <full-commit-sha>

   # or by digest (immutable even if the tag is re-pushed) - preferred
   node scripts/pin-renderer-image.mjs --digest sha256:<manifest-digest>
   ```

   This rewrites the single `image:` line in
   `marafis-infra/infra/social/renderer-deployment.yaml`.

3. Confirm the package is pullable from the cluster:

   - If the GHCR package is **public**, nothing else is needed.
   - If it is **private**, create a pull secret and reference it (see §2.3). Alternatively, the
     renderer Deployment needs `imagePullSecrets`.

> Do not sync before this step. Argo will otherwise report `ImagePullBackOff` for the renderer.

---

## 2. Create the Kubernetes Secrets (out of band)

Secrets are never committed. Both commands are run by you against the cluster.

### 2.1 `social-secrets` (namespace `social`)

The namespace is created by Argo at sync time. Create the Secret **after** the namespace exists, or
create the namespace manually first:

```bash
kubectl create namespace social --dry-run=client -o yaml | kubectl apply -f -
```

Then:

```bash
kubectl -n social create secret generic social-secrets \
  --from-literal=postgres-password='<REPLACE: 32+ random chars>' \
  --from-literal=n8n-encryption-key='<REPLACE: 64 hex chars, generate once and NEVER change>' \
  --from-literal=telegram-bot-token='<REPLACE: from @BotFather>' \
  --from-literal=telegram-chat-id='<REPLACE: numeric chat id>' \
  --from-literal=telegram-allowed-user-id='<REPLACE: numeric Telegram user id of the approver>' \
  --from-literal=facebook-page-id='<REPLACE: page id>' \
  --from-literal=facebook-page-access-token='<REPLACE: long-lived page token>'
```

Generate the two cryptographic values with:

```bash
openssl rand -base64 32     # postgres-password
openssl rand -hex 32        # n8n-encryption-key
```

**Optional, only when activating the LinkedIn API later** (these keys are `optional: true`, so
their absence never blocks startup):

```bash
kubectl -n social patch secret social-secrets --type merge -p "$(cat <<'EOF'
{"stringData":{
  "linkedin-client-id":"<REPLACE>",
  "linkedin-client-secret":"<REPLACE>",
  "linkedin-access-token":"<REPLACE>",
  "linkedin-organization-urn":"urn:li:organization:<REPLACE>"
}}
EOF
)"
```

Rules:
- `n8n-encryption-key` must never change after first start, or every n8n credential becomes
  unreadable.
- The n8n UI is **not** exposed publicly; there is no ingress for `n8n`.
- LinkedIn keys are optional by design: a missing LinkedIn credential must not block startup.

### 2.2 `grafana-admin` (namespace `monitoring`) — only when you deploy monitoring

```bash
kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f -
kubectl -n monitoring create secret generic grafana-admin \
  --from-literal=admin-user=admin \
  --from-literal=admin-password='<REPLACE: 24+ random chars>'
```

### 2.3 Private GHCR packages (only if applicable)

```bash
kubectl -n social create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io \
  --docker-username='<REPLACE: github user>' \
  --docker-password='<REPLACE: PAT with read:packages>'
```

Then add to the renderer (and n8n, if mirrored) pod spec:

```yaml
      imagePullSecrets:
        - name: ghcr-pull
```

---

## 3. Push order

1. **`marafis-social`** → `main` (triggers CI, publishes the image).
2. Pin the image (§1) and commit to **`marafis-infra`**.
3. **`marafis-infra`** → the branch your `root-app` tracks (`main`).

`root-app` watches `infra/argocd` with `prune: true`, so pushing
`infra/argocd/social-app.yaml` makes Argo CD discover the new Application automatically. Nothing is
synced by pushing alone if auto-sync is enabled on `root-app` — **it will sync**. If you want a
manual gate, disable auto-sync on `root-app` first or create the Application disabled.

---

## 4. Sync sequence and resource ordering

`marafis-social` syncs `infra/social` with these waves. Argo applies a wave, waits for health, then
continues — this is what makes first installation deterministic:

| Wave | Resources | Why here |
|---|---|---|
| `-5` | Namespace `social` | must exist first (also created by `CreateNamespace=true`) |
| `-4` | LimitRange, ResourceQuota | must exist before any pod is admitted |
| `-3` | ConfigMaps: migrations, workflows | consumed by the n8n init container |
| `-2` | PostgreSQL Service + StatefulSet | database must be Ready before migrations run |
| `-1` | (none in `social`; ollama PVC at `-1` in its own app) | |
| `0` | Renderer Service + Deployment | independent of the database |
| `1` | n8n Service + Deployment | its init container runs migrations |

Facts that make first install safe:

- The migration init container **waits** for `pg_isready` (up to 120 s) before touching the database,
  so a slow first start of PostgreSQL is not a failure.
- Migrations are **idempotent** and recorded in `public.social_schema_migrations`; a restart skips
  already-applied files.
- n8n does not start until migrations succeed, so a broken migration cannot leave a half-initialised
  instance serving traffic.
- Subsequent upgrades: add a migration file, regenerate the ConfigMap, push. The init container
  applies only the new file.

### Application ordering

| Wave | Application | Depends on |
|---|---|---|
| `6` | `marafis-monitoring` | nothing in `social` (independent) |
| `10` | `marafis-social` | namespace + quota creation (self-contained) |
| `12` | `marafis-social-ollama` | **optional**; `social` namespace. Not required by `marafis-social` |

Waves are per-Application: Argo does not enforce ordering *between* Applications reliably. Sync
`marafis-monitoring` → `marafis-social` → `marafis-social-ollama` manually in that order.

---

## 5. Health checks after sync

```bash
# 1. Application state
kubectl -n argocd get application marafis-social -o wide

# 2. namespace objects
kubectl -n social get pvc,cm,quota,limitrange
kubectl -n social get pods -o wide

# 3. migrations actually applied (psql lives in the postgres image, not in n8n)
kubectl -n social exec deploy/social-postgres -- \
  psql -U social -d social -c 'select name, applied_at from public.social_schema_migrations order by name;'
# expect 001_schema.sql, 002_functions.sql, 003_seed_topics.sql, 004_manual_linkedin.sql

# 4. the safety net is in place
kubectl -n social exec deploy/social-postgres -- \
  psql -U social -d social -c "select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='social' order by 1;"
# expect claim_due_drafts, compute_content_hash, expire_stale_drafts,
#        mark_manual_published, record_approval, settle_publication, touch_updated_at

# 5. renderer answers
kubectl -n social exec deploy/social-renderer -- \
  node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>r.text()).then(console.log)"

# 6. n8n is healthy (the image ships node, not wget)
kubectl -n social exec deploy/social-n8n -c n8n -- \
  node -e "fetch('http://127.0.0.1:5678/healthz').then(r=>r.text()).then(console.log)"
```

Expected: `marafis-social` = **Synced / Healthy**, PostgreSQL `1/1`, renderer `1/1`, n8n `1/1`,
three PVCs `Bound`.

### First-run actions (manual, once)

```bash
# import the workflows (they import UNPUBLISHED)
kubectl -n social exec deploy/social-n8n -c n8n -- n8n import:workflow --separate --input=/workflows
```

Then in the n8n UI (port-forward locally, do not expose publicly):

```bash
kubectl -n social port-forward deploy/social-n8n 5678:5678
```

1. Create credentials `social-postgres` and `social-telegram`.
2. Open each workflow and **Publish** it (n8n 2.x replaced the activate/deactivate toggle with
   publish/unpublish).
3. Run `01 - Generate Draft` manually once to confirm the renderer and Telegram round-trip.

### Post-deploy smoke test (LinkedIn stays disabled)

```sql
-- after approving a LinkedIn draft in Telegram
select id, platform, status from social.draft order by created_at desc limit 5;
-- a LinkedIn draft must be READY_FOR_MANUAL_PUBLICATION, never APPROVED/SENDING
select publication_id, hash8, age_hours from social.v_manual_queue;
-- no LinkedIn publication may exist in a claimable state
select count(*) from social.publication where platform='linkedin' and state in ('READY','SENDING');
-- expected: 0
```

---

## 6. Rollback

| Situation | Action |
|---|---|
| Bad manifest, Application unhealthy | Revert the commit in `marafis-infra`; Argo self-heals to the previous state |
| Bad image | Re-pin to the previous `sha-<commit>`; Argo rolls the Deployment |
| Bad migration | Migrations are additive and recorded; revert the file, add a corrective migration. **Never** edit an applied migration in place |
| Need to stop everything | Disable auto-sync on `marafis-social`, then `argocd app rollback marafis-social <history-id>` |
| Full teardown | `prune: false` means deleting the Application leaves resources behind. Delete PVCs explicitly and deliberately - they hold the database |

Argo history based rollback:

```bash
argocd app history marafis-social
argocd app rollback marafis-social <id>
```

Because `prune: false` is set deliberately, **rollback never deletes a PVC**. That is intentional:
losing the database to a botched rollback is worse than a lingering volume.

---

## 7. Capacity check before sync

Declared by `infra/social` (+ optional ollama):

| | Requests CPU | Requests mem | Limits CPU | Limits mem | Storage |
|---|---|---|---|---|---|
| PostgreSQL | 100m | 192Mi | 500m | 640Mi | 5Gi |
| n8n | 200m | 512Mi | 750m | 1Gi | 2Gi |
| Renderer | 50m | 96Mi | 250m | 256Mi | - |
| **Subtotal** | **350m** | **800Mi** | **1500m** | **~1.9Gi** | **7Gi** |
| Ollama (optional) | 300m | 512Mi | 1500m | 2560Mi | 8Gi |
| **Total** | **650m** | **~1.3Gi** | **3000m** | **~4.4Gi** | **15Gi** |

Guards: `ResourceQuota` caps the namespace at `1500m` / `3Gi` requests, `4` / `6Gi` limits, 3 PVCs and
`25Gi` storage. `LimitRange` prevents any pod from being BestEffort.

Before syncing, confirm the cluster has the headroom:

```bash
kubectl describe nodes | grep -A6 'Allocated resources'
kubectl get pvc -A
```

If NII is still running, expect the cluster to be tight - see the NII retirement procedure.

---

## 8. Monitoring: staged, never duplicated

The monitoring migration is **deliberately not active**. Two mechanisms keep it safe:

1. `marafis-monitoring` points at `infra/monitoring`, and Argo's directory source is **non-recursive**.
   `infra/monitoring/cutover/grafana-ingress.yaml` therefore is **not applied**.
2. The NII Ingress `grafana` in namespace `nii` still owns `grafana.marafis.com`.

**Do not create a second Ingress for `grafana.marafis.com`.** The cutover is:

```bash
# 1. verify the new stack in-cluster (no public traffic yet)
kubectl -n monitoring port-forward svc/grafana 3000:3000
#    -> open http://localhost:3000, log in with the grafana-admin credentials
# 2. only then remove the old Ingress (this is the NII side, a separate approved step)
kubectl -n nii delete ingress grafana
# 3. promote the cutover manifest (commit, do not kubectl apply)
git mv infra/monitoring/cutover/grafana-ingress.yaml infra/monitoring/grafana-ingress.yaml
```

No DNS change is needed: `grafana.marafis.com` already resolves to `94.130.107.251`.

---

## 9. Troubleshooting

| Symptom | Likely cause | Check |
|---|---|---|
| Renderer `ImagePullBackOff` | image still `sha-REPLACE_ME`, or private package without pull secret | §1, §2.3 |
| n8n `CreateContainerConfigError` | `social-secrets` missing or key names wrong | `kubectl -n social describe pod` |
| n8n init container `CrashLoopBackOff` | migration failure or PostgreSQL not reachable | `kubectl -n social logs deploy/social-n8n -c migrate` |
| n8n `CrashLoopBackOff` after start | encryption key changed, or DB schema owned by another user | `kubectl -n social logs deploy/social-n8n -c n8n --previous` |
| Workflows fail with `$env is not defined` | `N8N_BLOCK_ENV_ACCESS_IN_NODE` not applied | manifest env block |
| Renderer returns 503 on `/render` | `sharp` missing from the image (optional dependency) | `docker run --rm <image> node -e "require('sharp')"` |
| Drafts stuck `PENDING_APPROVAL` | Telegram credential or chat id wrong | n8n → Executions |
| Approve button does nothing / execution fails with `unauthorized_user` | The presser is not `TELEGRAM_ALLOWED_USER_ID` | compare `from.id` in the execution data with the Secret key |
| Execution fails with `unauthorized_chat` | Callback came from another chat (e.g. a forwarded message or a different group) | `TELEGRAM_CHAT_ID` |
| LinkedIn draft shows `APPROVED` | guard bypassed - **stop and investigate** | `select state from social.publication where platform='linkedin'` |

---

## 10. What not to do

- Do not lower `N8N_BLOCK_ENV_ACCESS_IN_NODE` further, and do not "fix" it by removing the flag.
- Do not delete the `social` PVCs to "reset" the environment; back up first.
- Do not set `LINKEDIN_AUTOPUBLISH_ENABLED=true` before API access is approved.
- Do not apply `infra/monitoring/cutover/` while the NII Grafana ingress exists.
- Do not enable `prune: true` on `marafis-social`; it would let a removed manifest delete a volume.
- Do not add an Ingress for n8n. Approval runs over Telegram long polling, outbound only.
