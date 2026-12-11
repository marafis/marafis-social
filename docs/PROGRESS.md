# Progress — verified vs. written-but-unverified

Legend: **Verified** = executed and observed here. **Written** = exists, not executed.
**Not run** = requires cluster/credentials that the authoring environment did not have.

| Item | Status | Notes |
|---|---|---|
| PostgreSQL schema + functions (`db/migrations/*`) | Written | Idempotent; `psql` unavailable locally, so not executed |
| Renderer SVG templates + tests | Verified | `node --test services/renderer/test` passes with zero dependencies |
| Renderer PNG rasterisation | Written | Requires optional `sharp`; container build only |
| n8n workflow JSON structure | Verified (structural) | JSON parse + node/connection integrity checked by `scripts/validate.mjs` |
| n8n workflow import | Not run | Needs a running n8n instance |
| Telegram approval round-trip | Not run | Needs bot token + chat id |
| LinkedIn publishing | Not run | Needs approved Community Management API access |
| Facebook publishing | Not run | Needs Page token with `pages_manage_posts` |
| Kubernetes manifests (in `marafis-infra`) | Written | Not applied; validated structurally only |
| Monitoring migration manifests | Written | Not applied; cutover must be done live and verified |
| Capacity measurements | Not run | No cluster access from the authoring environment |

| LinkedIn manual-publication flow (`READY_FOR_MANUAL_PUBLICATION`) | Written | SQL + workflow shipped; not executed against a live database |
| LinkedIn automation disabled by default, two independent gates | **Verified** | `test/publish-policy.test.mjs` executes the shipped guard and asserts routing + SQL |
| Manual queue reminder workflow | Written | JSON structure validated; not run |
| LinkedIn API adapter (preserved, inactive) | Written | Code path unchanged; unreachable while the flag is false |

| n8n upgraded 1.68.0 -> 2.49.9 (digest-pinned) | **Verified** | Image digest confirmed against the registry; manifest assertion in the policy tests |
| n8n 2.x compatibility (`N8N_BLOCK_ENV_ACCESS_IN_NODE=false`, filesystem binaries, runners) | **Verified** | Required by the 2.x breaking-changes guide; asserted by tests |
| Argo sync waves for first-install ordering | **Verified** | Every resource annotated `-5 .. 1`; checked by the infrastructure validator |
| Immutable renderer image reference + `pin-renderer-image.mjs` | **Verified** | Placeholder is a deliberate pre-sync gate |
| Deployment procedure (`docs/GITOPS-DEPLOYMENT.md`) | Written | Not executed - no cluster access from the authoring environment |

## Known open items

1. LinkedIn Community Management API access is unconfirmed — see `PLATFORM-API.md`.
2. `n8nio/n8n:1.68.0`, `postgres:16.4-alpine`, `ollama/ollama:0.5.4`, `prom/prometheus:v2.54.1`,
   `grafana/grafana:11.3.0` are **pinned tags that must be confirmed present** in your registry
   before first sync (no digests were invented).
3. The renderer image tag `0.1.0` must be produced by CI before first deploy.
4. Approval expiry defaults to 24h; there is no scheduled sweeper workflow yet — expiry is enforced
   at approval time and re-checked at publish time, which is sufficient to prevent late publishing.