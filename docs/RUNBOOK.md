# Runbook

## 1. First deployment

```bash
# 1. secret (see SECRETS.md) — required before pods can start
# 2. sync the Argo CD application (you, not automation)
argocd app sync marafis-social
# 3. import workflows
kubectl -n social exec deploy/social-n8n -- n8n import:workflow --separate --input=/workflows
```

Workflows import **unpublished**. Use **Publish** in the n8n 2.x UI after configuring credentials.

## 2. Daily operations

| Check | Command |
|---|---|
| Drafts awaiting approval | `select id, platform, left(content_hash,8) from social.draft where status='PENDING_APPROVAL';` |
| Stuck SENDING | `select id, platform, attempts, last_attempt_at from social.publication where state='SENDING' and last_attempt_at < now() - interval '15 minutes';` |
| Unreconciled UNKNOWN | `select * from social.publication where state='UNKNOWN';` |
| Audit trail | `select created_at, entity, entity_id, event, actor from social.audit_event order by created_at desc limit 50;` |

## 3. Approval does not arrive in Telegram

1. Confirm the bot token is valid: `curl -s "https://api.telegram.org/bot$TOKEN/getMe"` (run by you; never paste the token).
2. Confirm the chat id matches the chat the bot was messaged from.
3. n8n → Executions → look for the `notify` execution error.
4. The draft stays `PENDING_APPROVAL`; nothing is published. Safe state.

## 4. Stale or wrong approval

Impossible by construction: the callback carries `draft_id:version:hash8` and
`social.record_approval()` re-reads the row `FOR UPDATE`, rejecting any mismatch of status,
version, or hash prefix. A rejected callback answers "stale approval" in Telegram and writes an
audit row only.

To force a re-approval after editing a draft:

```sql
update social.draft
   set version = version + 1,
       status  = 'PENDING_APPROVAL',
       content_hash = social.compute_content_hash(body, hashtags, cta, image_sha256),
       updated_at = now()
 where id = '<draft-id>';
-- then re-notify via the n8n "notify" workflow
```
The old approval row is retained for audit but can never satisfy the new hash.

## 5. Publication stuck in SENDING

SENDING means the request may have reached the platform. **Do not re-run blindly.**

```sql
-- If you have established the post does NOT exist on the platform:
select social.settle_publication('<publication-id>', 'READY', null, null, 'manual reset after verification', 0);
```
Otherwise move it to UNKNOWN and let the reconcile workflow decide:
```sql
select social.settle_publication('<publication-id>', 'UNKNOWN', null, null, 'worker died mid-flight', 0);
```

## 6. UNKNOWN reconciliation

`04-reconcile-unknown` polls the platform for posts tagged with the draft's idempotency key.
- Post exists → `CONFIRMED` with the platform id.
- Post absent and attempts < 3 → back to `READY`.
- Post absent and attempts >= 3 → `FAILED` for human review.

Never convert UNKNOWN → READY without a platform check; that is the duplicate-post path.

## 7. Retry policy

| Condition | Action |
|---|---|
| `429`, `5xx`, timeout **before** response | retry with same idempotency key, backoff `attempts²` minutes |
| Timeout **after** request sent (ambiguous) | `UNKNOWN`, reconcile only |
| `401/403` | `FAILED`, alert; token/permission problem, retrying makes it worse |
| `4xx` validation | `FAILED`, content problem |

## 8. Ollama (optional)

Ollama is a **separate Argo CD application** (`marafis-social-ollama`). The platform runs without it;
drafting falls back to templates. Models are **never pulled at startup**.

```bash
# one-off model pull, after the pod is Running
kubectl -n social exec deploy/ollama -- ollama pull llama3.2:3b
kubectl -n social exec deploy/ollama -- ollama list
```
If the node cannot fit the model, the pod will be evicted; set `OLLAMA_ENABLED=false` and the
drafting workflow uses templates instead.

## 9. Backup

```bash
kubectl -n social exec statefulset/social-postgres -- \
  pg_dump -U social -d social -Fc > social-$(date +%F).dump
```
Run weekly until an automated backup job is approved. Store off-cluster.

## 10. Logs

```bash
kubectl -n social logs deploy/social-n8n --tail=200
kubectl -n social logs deploy/renderer --tail=200
```
Logs never contain tokens: renderer logs only template ids and hashes; n8n HTTP nodes have
"include headers" disabled on error output.

## 11. Manual LinkedIn publication

LinkedIn automated publishing is off by default. The `05 - Manual LinkedIn Queue` workflow sends
one reminder per day for the oldest approved draft; the **Mark as published** button records the
publication. Full procedure: `docs/LINKEDIN-MANUAL-PUBLISHING.md`.

```sql
-- what is waiting for a human
SELECT publication_id, hash8, age_hours FROM social.v_manual_queue;
```

If the button was pressed by mistake, correct it explicitly - `mark_manual_published()` only
accepts rows in state `MANUAL`, so an automated publication can never be marked this way.
