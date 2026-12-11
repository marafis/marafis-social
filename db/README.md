# Database

Schema: **`social`** (isolated from n8n's own tables, which n8n creates in `public`).

Migrations are **idempotent** and applied in filename order by the `migrate` init-container of the
n8n deployment (see `marafis-infra/infra/social/`). The runner records each file in
`public.social_schema_migrations` and skips files already recorded.

| File | Contents |
|---|---|
| `001_schema.sql` | Tables, constraints, indexes, `updated_at` triggers |
| `002_functions.sql` | `compute_content_hash`, `record_approval`, `claim_due_drafts`, `settle_publication`, `expire_stale_drafts`, `v_pipeline` |
| `003_seed_topics.sql` | Three starter topics |

## Why the state machine is in SQL

n8n guarantees at-least-once execution. If approval and the duplicate-publish guard lived in the
workflow, a retry could publish unapproved or duplicate content. Instead:

- `record_approval()` re-reads the draft `FOR UPDATE` and rejects any mismatch in status, version,
  or hash prefix — a stale Telegram button cannot approve newer content.
- `claim_due_drafts()` uses `FOR UPDATE SKIP LOCKED`, so two concurrent executions cannot claim the
  same publication.
- `publication.idempotency_key` is unique and stable per draft, so platform retries reuse it.
- `settle_publication()` is the single write path for CONFIRMED/FAILED/UNKNOWN/READY.

## Applying manually

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_schema.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/002_functions.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/003_seed_topics.sql
```

`psql` was not available in the authoring environment, so these scripts have **not been executed**.
They are written to be idempotent; still, run them against a scratch database first.