# Platform API access

Both platforms are free to use. Neither is assumed to be approved — verify before building on them.

## LinkedIn — company page publishing

> **Status: automated publishing is DISABLED by default.** Approved LinkedIn drafts are stored as
> `READY_FOR_MANUAL_PUBLICATION` and posted by a human. The adapter documented below is kept and
> works, but only runs when `LINKEDIN_AUTOPUBLISH_ENABLED=true`.
> See `docs/LINKEDIN-MANUAL-PUBLISHING.md` for the operating procedure.


| Item | Detail |
|---|---|
| Product | **Community Management API** (Marketing Developer Platform) |
| Endpoint | `POST https://api.linkedin.com/rest/posts` |
| Required header | `LinkedIn-Version: YYYYMM` (this repo defaults to `202401`) |
| Required scope | `w_organization_social` |
| Author field | `urn:li:organization:<page-id>` |
| Images | `POST /rest/images?action=initializeUpload` → upload binary to the returned URL → reference the image URN |
| Approval | **Gated.** Microsoft documents that Community Management APIs are *"only available to registered legal organizations for commercial use cases"*; personal email addresses fail vetting. The development tier is rate-limited (on the order of 500 calls / 24 h). |

**Blocker to confirm before build:** Marafis must have a registered legal entity, a business email
address, and a LinkedIn Page it administers. Without approval, publishing to a company page through
the official API is not possible; the compliant fallback is manual posting.

**Rate limit handling:** the publish workflow treats `429` as retryable with backoff, and the
development-tier ceiling (~500 calls/day) is far above the expected volume (a few posts/day).

## Meta / Facebook — Page publishing

| Item | Detail |
|---|---|
| Product | Facebook Graph API (Pages) |
| Endpoint | `POST https://graph.facebook.com/{version}/{page-id}/photos` (image) or `/{page-id}/feed` (text/link) |
| Token | **Page** access token (long-lived), not the user token |
| Permission | `pages_manage_posts` (+ `pages_read_engagement` for reconciliation reads) |
| Version | Pinned per call; this repo defaults to `v21.0` |
| Approval | For **your own** Page, Standard Access is normally granted without App Review or Business Verification. Advanced Access (other people's Pages) requires review. Verify in the App Dashboard. |

**Reconciliation read:** `GET /{page-id}/feed?fields=id,created_time,message` is used by
`04-reconcile-unknown` to establish whether an ambiguous post actually landed.

## Telegram — approval channel

| Item | Detail |
|---|---|
| Bot token | @BotFather |
| Transport | **Long polling** (n8n Telegram Trigger) — outbound only, so **no public ingress and no TLS certificate are required** for approvals |
| Approval payload | `callback_data` = `<decision>:<draft_id>:<version>:<hash8>` (≤ 64 bytes) |
| Security | Only the configured `TELEGRAM_CHAT_ID` is authorised; the approval function also re-verifies the draft hash |

Switching to webhooks later requires a public HTTPS endpoint plus `secret_token`; long polling is
deliberate to avoid new DNS/TLS surface.

## What is deliberately not used

- No scraping, no browser automation, no unofficial endpoints.
- No paid image-generation or LLM API. Images are rendered locally from SVG templates; drafting
  uses local Ollama or templates.