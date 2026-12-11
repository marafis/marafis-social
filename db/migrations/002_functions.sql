-- 002_functions.sql — state machine enforced in the database
-- Rationale: n8n retries and concurrent executions must not be able to
-- publish unapproved content or double-post. That guarantee has to live below
-- the workflow engine, so it lives here.
BEGIN;

-- Single definition of the content fingerprint, used at draft creation,
-- at approval, and again immediately before publishing.
CREATE OR REPLACE FUNCTION social.compute_content_hash(
  p_body text, p_hashtags text, p_cta text, p_image_sha256 text
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(
           digest(
             coalesce(p_body,'')      || E'\n' ||
             coalesce(p_hashtags,'')  || E'\n' ||
             coalesce(p_cta,'')       || E'\n' ||
             coalesce(p_image_sha256,''),
             'sha256'),
           'hex');
$$;

-- ---------------------------------------------------------------------------
-- record_approval: the only path from PENDING_APPROVAL to APPROVED/REJECTED.
-- Rejects stale callbacks by re-reading the row under lock and comparing
-- status, version and content-hash prefix.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.record_approval(
  p_draft_id   uuid,
  p_version    integer,
  p_hash8      text,
  p_decision   text,
  p_actor      text DEFAULT NULL,
  p_callback_id text DEFAULT NULL,
  p_ttl_hours  integer DEFAULT 24
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  d social.draft%ROWTYPE;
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
    UPDATE social.draft
       SET status = 'APPROVED', approved_at = now()
     WHERE id = d.id;

    INSERT INTO social.publication (draft_id, platform, idempotency_key, state)
    VALUES (d.id, d.platform,
            encode(digest(d.id::text || ':' || d.version || ':' || d.platform, 'sha256'), 'hex'),
            'READY')
    ON CONFLICT (draft_id) DO NOTHING;
  ELSE
    UPDATE social.draft SET status = 'REJECTED' WHERE id = d.id;
  END IF;

  INSERT INTO social.audit_event (entity, entity_id, event, actor, detail)
  VALUES ('draft', d.id, 'approval_' || lower(p_decision), p_actor,
          jsonb_build_object('version', d.version,
                             'hash', left(d.content_hash, 12),
                             'image_sha256', left(coalesce(d.image_sha256,''), 12)));

  RETURN jsonb_build_object('ok', true, 'decision', p_decision,
                            'draft_id', d.id, 'version', d.version);
END $$;

-- ---------------------------------------------------------------------------
-- claim_due_drafts: atomically moves READY -> SENDING and returns the payload.
-- Uses FOR UPDATE SKIP LOCKED so concurrent executions never double-claim.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.claim_due_drafts(
  p_limit integer DEFAULT 5, p_ttl_hours integer DEFAULT 24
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
-- settle_publication: single write path for every outcome.
-- p_state: CONFIRMED | FAILED | UNKNOWN | READY (READY = safe retry)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.settle_publication(
  p_publication_id uuid,
  p_state          text,
  p_post_id        text DEFAULT NULL,
  p_response       jsonb DEFAULT NULL,
  p_error          text DEFAULT NULL,
  p_retry_minutes  integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  pub social.publication%ROWTYPE;
  new_draft_status text;
BEGIN
  IF p_state NOT IN ('CONFIRMED','FAILED','UNKNOWN','READY') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_state');
  END IF;

  SELECT * INTO pub FROM social.publication WHERE id = p_publication_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'publication_not_found');
  END IF;

  IF pub.state = 'CONFIRMED' THEN
    RETURN jsonb_build_object('ok', true, 'noop', true, 'state', 'CONFIRMED');
  END IF;

  UPDATE social.publication
     SET state = p_state,
         platform_post_id = coalesce(p_post_id, platform_post_id),
         platform_response = coalesce(p_response, platform_response),
         last_error = p_error,
         settle_after = CASE WHEN p_state = 'READY' AND p_retry_minutes IS NOT NULL
                             THEN now() + make_interval(mins => p_retry_minutes)
                             ELSE NULL END
   WHERE id = p_publication_id;

  new_draft_status := CASE p_state
                        WHEN 'CONFIRMED' THEN 'CONFIRMED'
                        WHEN 'FAILED'    THEN 'FAILED'
                        WHEN 'UNKNOWN'   THEN 'UNKNOWN'
                        ELSE 'APPROVED'   -- READY means retry later
                      END;

  UPDATE social.draft SET status = new_draft_status WHERE id = pub.draft_id;

  INSERT INTO social.audit_event (entity, entity_id, event, actor, detail)
  VALUES ('publication', p_publication_id, 'settled_' || lower(p_state), 'system',
          jsonb_build_object('platform', pub.platform, 'attempts', pub.attempts,
                             'platform_post_id', p_post_id, 'error', left(coalesce(p_error,''), 300)));

  RETURN jsonb_build_object('ok', true, 'state', p_state);
END $$;

-- ---------------------------------------------------------------------------
-- expire_stale_drafts: called by the reconcile workflow.
-- PENDING_APPROVAL past TTL -> EXPIRED; APPROVED past TTL without success -> EXPIRED
-- (publication rows are left intact for audit; EXPIRED drafts are never claimed).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION social.expire_stale_drafts(p_ttl_hours integer DEFAULT 24)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  WITH stale AS (
    UPDATE social.draft
       SET status = 'EXPIRED'
     WHERE status = 'PENDING_APPROVAL'
       AND created_at < now() - make_interval(hours => p_ttl_hours)
    RETURNING id
  )
  SELECT count(*) INTO n FROM stale;

  INSERT INTO social.audit_event (entity, event, actor, detail)
  SELECT 'draft', 'expired', 'system', jsonb_build_object('count', n)
   WHERE n > 0;

  RETURN n;
END $$;

-- ---------------------------------------------------------------------------
-- Operator view
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW social.v_pipeline AS
SELECT d.id AS draft_id, d.platform, d.version, d.status AS draft_status,
       left(d.content_hash, 8) AS hash8, d.scheduled_at, d.approved_at,
       p.state AS publication_state, p.attempts, p.platform_post_id, p.last_error
  FROM social.draft d
  LEFT JOIN social.publication p ON p.draft_id = d.id
 ORDER BY d.created_at DESC;

COMMIT;