-- 001_schema.sql — marafis-social schema
-- Idempotent: safe to re-run. Applied by the migrate init-container in order.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA  IF NOT EXISTS social;

CREATE TABLE IF NOT EXISTS public.social_schema_migrations (
  name       text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION social.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Content topic backlog (researched, human- or AI-proposed subjects)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS social.topic_queue (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title      text NOT NULL,
  angle      text,
  source_url text,
  status     text NOT NULL DEFAULT 'NEW'
             CHECK (status IN ('NEW','USED','SKIPPED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS topic_queue_title_uq ON social.topic_queue (lower(title));

-- ---------------------------------------------------------------------------
-- Drafts: one row = one post for exactly one platform.
-- status follows the approved lifecycle:
--   DRAFT -> PENDING_APPROVAL -> APPROVED -> SENDING -> CONFIRMED
--   plus REJECTED, FAILED, UNKNOWN, and the guards SUPERSEDED / EXPIRED
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS social.draft (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform     text NOT NULL CHECK (platform IN ('linkedin','facebook')),
  topic_id     uuid REFERENCES social.topic_queue(id) ON DELETE SET NULL,
  version      integer NOT NULL DEFAULT 1 CHECK (version > 0),
  status       text NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
                 'DRAFT','PENDING_APPROVAL','APPROVED','SENDING',
                 'CONFIRMED','REJECTED','FAILED','UNKNOWN','SUPERSEDED','EXPIRED')),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
  hashtags     text,
  cta          text,
  template_id  text NOT NULL DEFAULT 'linkedin-square',
  image_svg    text,
  image_sha256 text CHECK (image_sha256 IS NULL OR image_sha256 ~ '^[0-9a-f]{64}$'),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  scheduled_at timestamptz NOT NULL DEFAULT now(),
  approved_at  timestamptz,
  telegram_chat_id    text,
  telegram_message_id bigint,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS draft_status_platform_idx ON social.draft (status, platform);
CREATE INDEX IF NOT EXISTS draft_scheduled_idx       ON social.draft (scheduled_at) WHERE status = 'APPROVED';

DROP TRIGGER IF EXISTS draft_touch ON social.draft;
CREATE TRIGGER draft_touch BEFORE UPDATE ON social.draft
  FOR EACH ROW EXECUTE FUNCTION social.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Approval: immutable record binding decision to exact content
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS social.approval (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id             uuid NOT NULL REFERENCES social.draft(id) ON DELETE CASCADE,
  draft_version        integer NOT NULL,
  content_hash         text NOT NULL,
  image_sha256         text,
  decision             text NOT NULL CHECK (decision IN ('APPROVE','REJECT')),
  decided_by           text,
  telegram_callback_id text,
  telegram_message_id  bigint,
  decided_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL,
  CONSTRAINT approval_draft_version_uq UNIQUE (draft_id, draft_version)
);
CREATE INDEX IF NOT EXISTS approval_draft_idx ON social.approval (draft_id);

-- ---------------------------------------------------------------------------
-- Publication: transport state, idempotency, platform identifiers
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS social.publication (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  draft_id          uuid NOT NULL UNIQUE REFERENCES social.draft(id) ON DELETE CASCADE,
  platform          text NOT NULL,
  idempotency_key   text NOT NULL UNIQUE,
  state             text NOT NULL DEFAULT 'READY'
                    CHECK (state IN ('READY','SENDING','CONFIRMED','FAILED','UNKNOWN')),
  platform_post_id  text,
  platform_response jsonb,
  attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error        text,
  last_attempt_at   timestamptz,
  settle_after      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS publication_state_idx ON social.publication (state, settle_after);

DROP TRIGGER IF EXISTS publication_touch ON social.publication;
CREATE TRIGGER publication_touch BEFORE UPDATE ON social.publication
  FOR EACH ROW EXECUTE FUNCTION social.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Audit trail: append-only
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS social.audit_event (
  id         bigserial PRIMARY KEY,
  entity     text NOT NULL,
  entity_id  uuid,
  event      text NOT NULL,
  actor      text,
  detail     jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_entity_idx ON social.audit_event (entity, entity_id, created_at DESC);

COMMIT;