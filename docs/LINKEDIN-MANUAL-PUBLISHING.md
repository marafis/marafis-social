# LinkedIn manual publishing

**Automated LinkedIn publishing is disabled by default.** It is never enabled implicitly, and the
system never falls back to browser automation, scraping or an unofficial endpoint.

This document is the operator workflow for publishing an approved draft to the **Marafis Company
Page** by hand.

## What the system does for you

| Step | Automated? |
|---|---|
| Draft written (AI-assisted or template) | yes |
| Branded graphic rendered | yes |
| Sent to Telegram for approval with image + reference | yes |
| Approval recorded, bound to the exact content and image hash | yes |
| Placement in the manual publication queue | yes |
| **Posting to LinkedIn** | **no - a human does this** |
| Recording the post URL / marking as published | yes, via a Telegram button |

Nothing is ever posted to LinkedIn by the software while `LINKEDIN_AUTOPUBLISH_ENABLED` is `false`.

## Daily workflow

1. **The reminder arrives** at 09:00 from the `Social 05 - Manual LinkedIn Queue` workflow. It
   contains the post copy, the hashtags, the CTA, and a `Ref:` code (the first 8 characters of the
   content hash).

2. **Get the graphic.** It is the image on the original approval message in the same Telegram chat.
   Match it by the `Ref:` code shown under the image. The image and the text you are about to post
   are the exact pair that was approved.

3. **Copy the text** from the reminder message into LinkedIn.

4. **Publish on the Marafis Company Page:** linkedin.com -> *Marafis* page -> **Create post** ->
   paste the text -> attach the graphic -> **Post**.

5. **Confirm in Telegram** with the **Mark as published** button on the reminder.
   - Workflow 02 calls `social.mark_manual_published(...)`, which moves the publication from
     `MANUAL` to `CONFIRMED` and records the actor and timestamp in `social.audit_event`.
   - If you want the post URL recorded, use the SQL below instead of the button.

## If you do not want to publish a queued draft

Reply with the reject action on the original approval message if it is still valid, or simply leave
it in the queue - **nothing is published automatically and nothing expires silently**. To drop it
explicitly:

```sql
UPDATE social.draft SET status = 'SUPERSEDED' WHERE id = '<draft-id>'::uuid;
UPDATE social.publication SET state = 'FAILED', last_error = 'superseded by operator'
 WHERE draft_id = '<draft-id>'::uuid AND state = 'MANUAL';
```

## Recording the published URL

```sql
SELECT social.mark_manual_published(
  '<publication-id>'::uuid,
  '<your name>',
  'https://www.linkedin.com/feed/update/<urn>',
  'posted from the LinkedIn UI'
);
```

## Inspecting the queue

```sql
-- everything waiting for a human
SELECT publication_id, hash8, age_hours, left(body, 60) AS preview
  FROM social.v_manual_queue;

-- full audit trail for one draft
SELECT created_at, event, actor, detail
  FROM social.audit_event
 WHERE entity_id = '<draft-id>'::uuid
 ORDER BY created_at;
```

## Two gates keep it off the network

1. **SQL is the first gate.** `record_approval()` writes LinkedIn approvals as
   `READY_FOR_MANUAL_PUBLICATION` with a publication row in state `MANUAL`.
   `claim_due_drafts()` only selects `state = 'READY'`, and additionally requires
   `d.platform <> 'linkedin' OR p_linkedin_autopublish`. A `MANUAL` row is therefore unreachable by
   the publisher even if something else changed.
2. **The workflow guard is the second gate.** `Autopublish Guard` in `03-publish.json` refuses any
   LinkedIn claim unless `LINKEDIN_AUTOPUBLISH_ENABLED` is exactly `true`, and routes it to a
   dead-end node with no path to any platform API.

`test/publish-policy.test.mjs` executes the shipped guard code and asserts the routing graph, so a
regression that re-opens the path fails the build.

## Activating the official API later

When LinkedIn approves Community Management API access (see `PLATFORM-API.md`):

1. Create the `linkedin-*` secret keys (they are `optional: true`, so their absence never blocks
   startup).
2. Set `LINKEDIN_AUTOPUBLISH_ENABLED: "true"` in `marafis-infra/infra/social/n8n-deployment.yaml`.
3. Re-sync; new LinkedIn approvals then queue for the automated publisher.

Existing `MANUAL` rows stay manual - they are not retroactively published. That is intentional.
