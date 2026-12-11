# JAG connector for Claude (MCP)

Lets Claude (claude.ai, desktop and mobile apps) list JAG properties, read **scheduled / preventive maintenance**, and add or update maintenance tasks. Robert signs in once through JAG's own Keycloak (password + passkey); Claude never sees either.

> **Not the same as:** tenant repair tickets (`prop_maintenance_tickets`), vehicle maintenance (VMS, `routes/ims/vms-maintenance.ts`), the Planner's Google Calendar link, or Claude's own Gmail/Drive connectors. This connector only touches `prop_scheduled_maintenance` (+ its completion log) and reads the property list.

Built 2026-12-11 in the "JAG — Main" chat, taking over the plan in the Claude Doc "JAG connector for Claude: build plan" (written in a separate chat). Differences from that plan: it runs inside the existing `jag-api` container (switched by `MCP_ENABLED`), not a new `jag-mcp` container; JAG runs on the Oracle VM, not Robert's PC; and the API itself now refuses Claude's tokens (see Security).

## Status

**DEPLOYED and switched on 2026-12-11 ~23:55 UTC** (Robert: "Deploy it"; merge `c091607` + fix `df288ba`). Backups in `/opt/jag/backups/predeploy-2026-12-11-mcp/` (.env, Caddyfile, compose, Keycloak realm export) + image `jag-api-rollback:2026-12-11-pre-mcp`. Setup script ran: scopes, clients `jag-mcp`/`claude-connector` (optional scopes trimmed to the two maintenance ones + `offline_access`), proxied DNS A `mcp.jagcorporate.com`, `MCP_CLIENT_SECRET` + `MCP_ENABLED=true` in `/opt/jag/jag-infra/.env`. **Live test** (jag-cron-service temporarily given the two scopes, removed after): 10 properties, 71 active tasks due Dec–Jan, add + update worked, test task deleted; swapped token 403 on /tenants, /finance/accounts and DELETE, 200 on maintenance. **Bug found live and fixed:** Keycloak reached at http://keycloak:8080 reports issuer `http://auth.jagcorporate.com:8080`, so the token exchange failed; the connector now sends X-Forwarded-Proto/Host/Port. **Still to do (Robert, ~2 min):** add the connector in claude.ai (URL `https://mcp.jagcorporate.com/mcp`, Client ID `claude-connector`) and sign in — his own passkey sign-in through Claude is not yet tested.

**Keycloak issuer gotcha:** Keycloak runs with `KC_HOSTNAME` (no scheme), so it derives its issuer from each request. Internal calls to `http://keycloak:8080` see issuer `http://auth.jagcorporate.com:8080/realms/jag`, which does not match tokens issued publicly. `auth.ts forwardedHeadersFor()` sends `X-Forwarded-Proto/Host/Port` for the public origin on the exchange call. Anything else in JAG that calls Keycloak internally with a public token will hit the same thing.

## Pieces

| Piece | Where |
|---|---|
| Settings | `jag-api/src/mcp/config.ts` — `MCP_ENABLED`, `MCP_CLIENT_SECRET`, `MCP_PUBLIC_URL` (default `https://mcp.jagcorporate.com/mcp`), optional `MCP_CLIENT_ID` (`jag-mcp`), `MCP_OAUTH_CLIENT_ID` (`claude-connector`), `MCP_API_BASE` |
| Sign-in checks + token exchange | `jag-api/src/mcp/auth.ts` |
| The four tools | `jag-api/src/mcp/tools.ts` |
| HTTP endpoint | `jag-api/src/mcp/router.ts`, mounted in `src/index.ts` only when `MCP_ENABLED=true` |
| API fence | `jag-api/src/middleware/auth.ts` — `mcpTokenAllowed()` + `azp` checks in `requireAuth()` |
| Public address | `jag-infra/caddy/Caddyfile` — `mcp.jagcorporate.com` (only `/mcp` and the metadata path pass; rest 404) + RFC 8414 metadata rewrites on `auth.jagcorporate.com` |
| Env wiring | `jag-infra/docker-compose.yml` (api service) — values live in `/opt/jag/jag-infra/.env` |
| Keycloak + DNS setup | `jag-infra/keycloak/setup-claude-connector.sh` (idempotent) |
| Tests | `jag-api/src/__tests__/mcp-connector.test.ts` (33), `mcp-api-fence.test.ts` (6) |

## Endpoints (host `mcp.jagcorporate.com`)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/.well-known/oauth-protected-resource/mcp` (and without `/mcp`) | none | RFC 9728 metadata: resource URL, issuer `https://auth.jagcorporate.com/realms/jag`, scopes |
| POST | `/mcp` | Bearer (Claude's Keycloak token) | MCP Streamable HTTP, stateless, JSON responses |
| GET / DELETE | `/mcp` | — | 405 |

No/invalid token → 401 with `WWW-Authenticate: Bearer resource_metadata="…"`.

## Tools

| Tool | Scope | API call(s) |
|---|---|---|
| `list_properties` (read-only) | `maintenance:read` | `GET /api/v1/properties?limit=500` |
| `list_maintenance_schedules` (read-only) | `maintenance:read` | `GET /api/v1/properties/scheduled-maintenance?property_id&status`; due-date range filtered in the connector |
| `add_maintenance_item` | `maintenance:write` | `POST /api/v1/properties/scheduled-maintenance` |
| `update_maintenance_item` | `maintenance:write` | `POST …/:id/complete` (when `mark_done`) and/or `PATCH …/:id` |

No delete tool. Every write is logged (`entity: MCP, action: TOOL_WRITE, via: claude`, user, tool, task id) → Loki.

## Security

- **The API checks only the token issuer, not who it was issued to.** So without extra rules, a token from Claude's sign-in would work on the whole API. `requireAuth()` therefore:
  - refuses any token with `azp = claude-connector` (401 `TOKEN_NOT_FOR_API`);
  - lets tokens with `azp = jag-mcp` reach only the six routes in `MCP_ALLOWED` (403 `MCP_ROUTE_NOT_ALLOWED` otherwise).
- Claude's token must have issuer `…/realms/jag`, audience `jag-mcp` (added only by the two scopes' audience mappers), not be expired, and be an access token. The tool checks the scope it needs.
- The connector never forwards Claude's token: it swaps it at Keycloak (standard token exchange, Keycloak 26.2) for a `jag-mcp` token for the same user, cached until 30 s before expiry. The API then applies its normal user lookup and row-level security.
- `claude-connector` is a public client: authorization code + PKCE S256 only, redirect only to Claude's callback, consent screen on, no realm roles in its tokens.

## Turn on (Robert's sign-off, STD-12)

1. Deploy the API as usual (`deploy.sh`), upload the Caddyfile, compose file and the setup script (LF endings).
2. On the VM: `sudo bash /opt/jag/jag-infra/keycloak/setup-claude-connector.sh` — creates scopes, clients, the DNS record, and writes `MCP_CLIENT_SECRET` into `/opt/jag/jag-infra/.env`.
3. Add `MCP_ENABLED=true` to `/opt/jag/jag-infra/.env`; `docker compose up -d --force-recreate api`; reload Caddy.
4. Check: `curl https://mcp.jagcorporate.com/.well-known/oauth-protected-resource/mcp` → JSON; `curl -X POST https://mcp.jagcorporate.com/mcp` → 401.

## Connect in Claude (Robert, ~2 min)

1. claude.ai → **Settings → Connectors → Add custom connector**.
2. Name `JAG Platform`; URL `https://mcp.jagcorporate.com/mcp`.
3. **Advanced settings → OAuth Client ID:** `claude-connector` (leave the secret empty).
4. **Connect** → sign in on `auth.jagcorporate.com` with password + passkey → approve the two permissions.
5. Optional: in the connector's tool settings, set the two write tools to "ask every time".

## Turn off

- Quick: `MCP_ENABLED=false` in `/opt/jag/jag-infra/.env` + `docker compose up -d --force-recreate api` (endpoint disappears).
- Cut existing sign-ins: Keycloak admin → realm jag → Clients → `claude-connector` → disable (or Sessions → sign out).
- Remove entirely: delete clients `claude-connector`, `jag-mcp`, client scopes `maintenance:read`/`maintenance:write`, the `mcp` DNS record, and remove `MCP_CLIENT_SECRET`.
