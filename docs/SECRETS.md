# Secrets

Principle: **nothing sensitive is ever committed.** Manifests reference a Kubernetes Secret named
`social-secrets` in namespace `social`, which is created out of band. `.env` is git-ignored.

## Required keys

| Secret key | Used by | How to obtain |
|---|---|---|
| `postgres-password` | postgres, n8n | Generate: `openssl rand -base64 32` |
| `n8n-encryption-key` | n8n | Generate: `openssl rand -hex 32` — **never change after first run** |
| `telegram-bot-token` | n8n Telegram credential | @BotFather |
| `telegram-chat-id` | n8n | Your numeric chat id |
| `telegram-allowed-user-id` | n8n | **Numeric Telegram user id of the only person allowed to approve.** `getUpdates` shows it as `from.id`; without it every approval is rejected |
| `linkedin-client-id` / `linkedin-client-secret` | OAuth flow | LinkedIn Developer Portal app |
| `linkedin-access-token` | publish workflow | OAuth 2.0 3-legged, `w_organization_social` |
| `linkedin-organization-urn` | publish workflow | `urn:li:organization:<id>` for the Marafis page |
| `facebook-page-id` | publish workflow | Page settings |
| `facebook-page-access-token` | publish workflow | Graph API, long-lived page token |

**All `linkedin-*` keys are optional.** Automated LinkedIn publishing is disabled by default, so
the application starts and runs without them; the Secret references in the Deployment are marked
`optional: true` precisely so a missing LinkedIn credential can never block startup. Add them only
when API access is approved and you intend to activate automated publishing.

## Creating the secret (run by you, out of band)

```bash
kubectl -n social create secret generic social-secrets \
  --from-literal=postgres-password="$(openssl rand -base64 32)" \
  --from-literal=n8n-encryption-key="$(openssl rand -hex 32)" \
  --from-literal=telegram-bot-token='<from BotFather>' \
  --from-literal=telegram-chat-id='<chat id>' \
  --from-literal=telegram-allowed-user-id='<numeric user id of the approver>' \
  --from-literal=linkedin-client-id='<id>' \
  --from-literal=linkedin-client-secret='<secret>' \
  --from-literal=linkedin-access-token='<token>' \
  --from-literal=linkedin-organization-urn='urn:li:organization:<id>' \
  --from-literal=facebook-page-id='<id>' \
  --from-literal=facebook-page-access-token='<token>'
```

> Do not paste real values into chat, tickets, or Git. Do not commit a `Secret` manifest.

## Grafana (monitoring namespace)

The migrated monitoring stack expects its own out-of-band secret, replacing the plaintext one that
currently lives in Git:

```bash
kubectl -n monitoring create secret generic grafana-admin \
  --from-literal=admin-user=admin \
  --from-literal=admin-password="$(openssl rand -base64 24)"
```

## n8n credentials

n8n stores Telegram/LinkedIn/Facebook credentials **encrypted in its database**, keyed by
`N8N_ENCRYPTION_KEY`. Losing or changing that key makes every stored credential unreadable.
After first start, create the credentials in the n8n UI (Postgres, Telegram, HTTP Header Auth for
LinkedIn/Facebook). They are not provisioned by manifests.

## Rotation

| Credential | Rotate how | Impact |
|---|---|---|
| Postgres password | `ALTER ROLE` + update Secret + restart n8n | brief downtime |
| `n8n-encryption-key` | **Do not rotate without re-entering all n8n credentials** | all credentials lost |
| LinkedIn token | Re-run OAuth; refresh tokens expire | publishing pauses |
| Facebook page token | Regenerate long-lived token | publishing pauses |
| Telegram token | Revoke in BotFather, update Secret, restart n8n | approvals pause |