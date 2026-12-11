-- 004_manual_linkedin.sql
-- LinkedIn automated publishing is DISABLED by default.
--
-- Approved LinkedIn drafts are not queued for the publisher at all: they land in
-- READY_FOR_MANUAL_PUBLICATION and their publication row is created in state
-- 'MANUAL'. Two independent gates keep LinkedIn off the network path:
--   1. a MANUAL publication is never selected by claim_due_drafts() (state filter)
--   2. claim_due_drafts() additionally excludes platform='linkedin' unless the
--      caller explicitly passes p_linkedin_autopublish = true
-- So even a mistake that flipped a row to 'READY' would still not publish.
--
-- The official API adapter (workflow 03) and its configuration remain in place,
-- ready to be switched on by setting LINKEDIN_AUTOPUBLISH_ENABLED=true.
--
-- Idempotent: safe to re-run.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Allow the new terminal-for-automation state on drafts
-- ---------------------------------------------------------------------------
ALTER TABLE social.draft DROP CONSTRAINT IF EXISTS draft_status_check;
ALTER TABLE social.draft ADD CONSTRAINT draft_status_check CHECK (status IN (
  'DRAFT','PENDING_APPROVAL','APPROVED','SENDING','CONFIRMED','REJECTED',
  'FAILED','UNKNOWN','SUPERSEDED','EXPIRED','READY_FOR_MANUAL_PUBLICATION'));

-- ---------------------------------------------------------------------------
-- 2. Allow a MANUAL publication state
-- ---------------------------------------------------------------------------
ALTER TABLE social.publication DROP CONSTRAINT IF EXISTS publication_state_check;
ALTER TABLE social.publication ADD CONSTRAINT publication_state_check CHECK (state IN (
  'READY','SENDING','CONFIRMED','FAILED','UNKNOWN','MANUAL'));

-- ---------------------------------------------------------------------------
-- 3. Manual publication bookkeeping
-- ---------------------------------------------------------------------------
ALTER TABLE social.publication ADD COLUMN IF NOT EXISTS manual_marked_at timestamptz;
ALTER TABLE social.publication ADD COLUMN IF NOT EXISTS manual_marked_by text;
ALTER TABLE social.publication ADD COLUMN IF NOT EXISTS manual_post_url text;

-- ---------------------------------------------------------------------------
-- 4. Retire the previous function signatures (a changed parameter list would
--    otherwise leave an overload behind that silently keeps the old behaviour)
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS social.record_approval(uuid, integer, text, text, text, text, integer);
DROP FUNCTION IF EXISTS social.claim_due_drafts(integer, integer);

-- ---------------------------------------------------------------------------
-- 5. record_approval gains the LinkedIn autopublish switch
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.record_approval(
  p_draft_id   uuid,
  p_version    integer,
  p_hash8      text,
  p_decision   text,
  p_actor      text DEFAULT NULL,
  p_callback_id text DEFAULT NULL,
  p_ttl_hours  integer DEFAULT 24,
  p_linkedin_autopublish boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  d social.draft%ROWTYPE;
  manual_only boolean;
BEGIN
  SELECT * INTO d FROM social.draft WHERE id = p_draft_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'draft_not_found');
  END IF;

  IF d.status <> 'PENDING_APPROVAL' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_pending', 'status', d.status);
  END IF;

  IF d.version <> p_version THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'version_mismatch',
                              'expected', d.version, 'received', p_version);
  END IF;

  IF left(d.content_hash, 8) <> lower(p_hash8) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'hash_mismatch');
  END IF;

  IF d.created_at < now() - make_interval(hours => p_ttl_hours) THEN
    UPDATE social.draft SET status = 'EXPIRED' WHERE id = d.id;
    RETURN jsonb_build_object('ok', false, 'reason', 'expired');
  END IF;

  IF p_decision NOT IN ('APPROVE','REJECT') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_decision');
  END IF;

  INSERT INTO social.approval (draft_id, draft_version, content_hash, image_sha256,
                               decision, decided_by, telegram_callback_id,
                               telegram_message_id, expires_at)
  VALUES (d.id, d.version, d.content_hash, d.image_sha256,
          p_decision, p_actor, p_callback_id,
          d.telegram_message_id, now() + make_interval(hours => p_ttl_hours))
  ON CONFLICT ON CONSTRAINT approval_draft_version_uq DO NOTHING;

  IF p_decision = 'APPROVE' THEN

    manual_only := (d.platform = 'linkedin' AND NOT coalesce(p_linkedin_autopublish, false));

    IF manual_only THEN
      -- Approved, but deliberately NOT queued for the publisher.
      UPDATE social.draft
         SET status = 'READY_FOR_MANUAL_PUBLICATION', approved_at = now()
       WHERE id = d.id;

      INSERT INTO social.publication (draft_id, platform, idempotency_key, state,
                                      manual_marked_at, manual_marked_by)
      VALUES (d.id, d.platform,
              encode(digest(d.id::text || ':' || d.version || ':' || d.platform, 'sha256'), 'hex'),
              'MANUAL', now(), p_actor)
      ON CONFLICT (draft_id) DO NOTHING;
    ELSE
      UPDATE social.draft
         SET status = 'APPROVED', approved_at = now()
       WHERE id = d.id;

      INSERT INTO social.publication (draft_id, platform, idempotency_key, state)
      VALUES (d.id, d.platform,
              encode(digest(d.id::text || ':' || d.version || ':' || d.platform, 'sha256'), 'hex'),
              'READY')
      ON CONFLICT (draft_id) DO NOTHING;
    END IF;

  ELSE
    UPDATE social.draft SET status = 'REJECTED' WHERE id = d.id;
  END IF;

  INSERT INTO social.audit_event (entity, entity_id, event, actor, detail)
  VALUES ('draft', d.id,
          CASE WHEN p_decision = 'APPROVE' AND d.platform = 'linkedin'
                    AND NOT coalesce(p_linkedin_autopublish, false)
               THEN 'approval_approve_manual_only'
               ELSE 'approval_' || lower(p_decision) END,
          p_actor,
          jsonb_build_object('version', d.version,
                             'hash', left(d.content_hash, 12),
                             'image_sha256', left(coalesce(d.image_sha256,''), 12),
                             'linkedin_autopublish', coalesce(p_linkedin_autopublish, false)));

  RETURN jsonb_build_object('ok', true, 'decision', p_decision,
                            'draft_id', d.id, 'version', d.version,
                            'manual_only', (p_decision = 'APPROVE' AND d.platform = 'linkedin'
                                            AND NOT coalesce(p_linkedin_autopublish, false)));
END $$;

-- ---------------------------------------------------------------------------
-- 6. claim_due_drafts gains the LinkedIn gate
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.claim_due_drafts(
  p_limit integer DEFAULT 5,
  p_ttl_hours integer DEFAULT 24,
  p_linkedin_autopublish boolean DEFAULT false
) RETURNS TABLE (
  publication_id uuid, draft_id uuid, platform text, draft_version integer,
  body text, hashtags text, cta text, content_hash text, image_svg text,
  scheduled_at timestamptz, attempts integer, idempotency_key text
)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT p.id
      FROM social.publication p
      JOIN social.draft d ON d.id = p.draft_id
     WHERE p.state = 'READY'
       AND d.status = 'APPROVED'
       AND d.scheduled_at <= now()
       AND (p.settle_after IS NULL OR p.settle_after <= now())
       AND d.approved_at IS NOT NULL
       AND d.approved_at >= now() - make_interval(hours => p_ttl_hours)
       -- SECOND GATE: LinkedIn is only claimable when explicitly enabled.
       AND (d.platform <> 'linkedin' OR coalesce(p_linkedin_autopublish, false))
     ORDER BY d.scheduled_at
     FOR UPDATE OF p SKIP LOCKED
     LIMIT p_limit
  ), claimed AS (
    UPDATE social.publication p
       SET state = 'SENDING',
           attempts = p.attempts + 1,
           last_attempt_at = now()
      FROM due
     WHERE p.id = due.id
    RETURNING p.id, p.draft_id, p.attempts, p.idempotency_key
  ), drafts AS (
    UPDATE social.draft d
       SET status = 'SENDING'
      FROM claimed c
     WHERE d.id = c.draft_id
    RETURNING d.id
  )
  SELECT c.id, d.id, d.platform, d.version, d.body, d.hashtags, d.cta,
         d.content_hash, d.image_svg, d.scheduled_at, c.attempts, c.idempotency_key
    FROM claimed c
    JOIN social.draft d ON d.id = c.draft_id;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Closure for the manual workflow: record that a human published it
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.mark_manual_published(
  p_publication_id uuid,
  p_actor          text DEFAULT NULL,
  p_post_url       text DEFAULT NULL,
  p_note           text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  pub social.publication%ROWTYPE;
BEGIN
  SELECT * INTO pub FROM social.publication WHERE id = p_publication_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'publication_not_found');
  END IF;

  IF pub.state = 'CONFIRMED' THEN
    RETURN jsonb_build_object('ok', true, 'noop', true, 'state', 'CONFIRMED');
  END IF;

  IF pub.state <> 'MANUAL' THEN
    -- Refuse to fake a confirmed publication for anything that went through the
    -- automated publisher: those must be settled from platform state instead.
    RETURN jsonb_build_object('ok', false, 'reason', 'not_manual', 'state', pub.state);
  END IF;

  UPDATE social.publication
     SET state = 'CONFIRMED',
         platform_post_id = coalesce(p_post_url, platform_post_id),
         manual_post_url = p_post_url,
         manual_marked_by = coalesce(p_actor, manual_marked_by),
         last_error = NULL
   WHERE id = p_publication_id;

  UPDATE social.draft SET status = 'CONFIRMED' WHERE id = pub.draft_id;

  INSERT INTO social.audit_event (entity, entity_id, event, actor, detail)
  VALUES ('publication', p_publication_id, 'manual_published', p_actor,
          jsonb_build_object('platform', pub.platform,
                             'post_url', p_post_url,
                             'note', left(coalesce(p_note,''), 300)));

  RETURN jsonb_build_object('ok', true, 'state', 'CONFIRMED', 'platform', pub.platform);
END $$;

-- ---------------------------------------------------------------------------
-- 8. Queue view for the manual publishing workflow
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW social.v_manual_queue AS
SELECT p.id           AS publication_id,
       d.id           AS draft_id,
       d.platform,
       d.version,
       left(d.content_hash, 8) AS hash8,
       d.body,
       d.hashtags,
       d.cta,
       p.manual_marked_at AS queued_at,
       round(extract(epoch FROM (now() - p.manual_marked_at)) / 3600.0, 1) AS age_hours
  FROM social.publication p
  JOIN social.draft d ON d.id = p.draft_id
 WHERE p.state = 'MANUAL'
 ORDER BY p.manual_marked_at;

COMMIT;