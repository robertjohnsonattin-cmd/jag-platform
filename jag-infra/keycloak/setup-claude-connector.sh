#!/usr/bin/env bash
# JAG connector for Claude (MCP) — one-time setup on the Oracle VM. Safe to re-run.
#
#   sudo bash /opt/jag/jag-infra/keycloak/setup-claude-connector.sh
#
# What it does (realm jag, Keycloak 26.2):
#   1. Client scopes maintenance:read and maintenance:write, each with an audience
#      mapper so tokens that carry them name jag-mcp as audience.
#   2. Confidential client jag-mcp — no login flows; "standard token exchange" on.
#      The API swaps Claude's token for a jag-mcp token with it. Its secret is
#      written to /opt/jag/jag-infra/.env as MCP_CLIENT_SECRET (never printed).
#   3. Public client claude-connector — authorization code + PKCE S256 only,
#      redirect to Claude's callback only, consent screen on, the two scopes as
#      optional scopes, no realm roles in its tokens. Robert's passkey step
#      applies as for every browser sign-in.
#   4. Cloudflare DNS: proxied A record mcp.jagcorporate.com, copied from the
#      api.jagcorporate.com record (same origin IP).
#
# It does NOT turn the connector on: set MCP_ENABLED=true in jag-infra/.env and
# recreate the api container (docker compose up -d --force-recreate api).
# Undo: delete clients claude-connector and jag-mcp, the two client scopes, the
# DNS record, and set MCP_ENABLED=false. See docs/claude-connector.md.

set -euo pipefail

ENV_FILE=/opt/jag/jag-infra/.env
KC_CONTAINER=jag-keycloak
CLAUDE_REDIRECTS='["https://claude.ai/api/mcp/auth_callback","https://claude.com/api/mcp/auth_callback"]'

[[ -r "$ENV_FILE" ]] || { echo "Cannot read $ENV_FILE" >&2; exit 1; }
get_env() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" | tr -d '\r'; }
KC_USER=$(get_env KEYCLOAK_ADMIN_USER); KC_PASS=$(get_env KEYCLOAK_ADMIN_PASSWORD)
REALM=$(get_env KEYCLOAK_REALM); REALM=${REALM:-jag}
CF_TOKEN=$(get_env CLOUDFLARE_API_TOKEN)
[[ -n "$KC_USER" && -n "$KC_PASS" ]] || { echo "KEYCLOAK_ADMIN_USER/PASSWORD missing in $ENV_FILE" >&2; exit 1; }

CFG="/tmp/kcadm-mcp-$$.config"
cleanup() { docker exec "$KC_CONTAINER" rm -f "$CFG" >/dev/null 2>&1 || true; }
trap cleanup EXIT

kc()  { docker exec    "$KC_CONTAINER" /opt/keycloak/bin/kcadm.sh "$@" --config "$CFG"; }
kci() { docker exec -i "$KC_CONTAINER" /opt/keycloak/bin/kcadm.sh "$@" --config "$CFG"; }

docker exec "$KC_CONTAINER" /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080 --realm master --user "$KC_USER" --password "$KC_PASS" \
  --config "$CFG" >/dev/null
echo "Keycloak admin login OK (realm $REALM)"

scope_id() { kc get client-scopes -r "$REALM" --fields id,name | jq -r --arg n "$1" '.[] | select(.name==$n) | .id'; }
client_id() { kc get clients -r "$REALM" -q clientId="$1" --fields id,clientId | jq -r --arg n "$1" '.[] | select(.clientId==$n) | .id'; }

# ── 1. Client scopes with jag-mcp audience ───────────────────────────────────
ensure_scope() {
  local name=$1 consent=$2 id
  id=$(scope_id "$name")
  if [[ -z "$id" ]]; then
    jq -n --arg n "$name" --arg c "$consent" '{
      name: $n, protocol: "openid-connect",
      description: ("JAG connector for Claude: " + $c),
      attributes: { "include.in.token.scope": "true", "display.on.consent.screen": "true", "consent.screen.text": $c }
    }' | kci create client-scopes -r "$REALM" -f - >/dev/null
    id=$(scope_id "$name")
    echo "created client scope $name"
  else
    echo "client scope $name exists"
  fi
  if ! kc get "client-scopes/$id/protocol-mappers/models" -r "$REALM" | jq -e '.[] | select(.name=="audience jag-mcp")' >/dev/null; then
    jq -n '{
      name: "audience jag-mcp", protocol: "openid-connect", protocolMapper: "oidc-audience-mapper",
      config: { "included.client.audience": "jag-mcp", "access.token.claim": "true", "id.token.claim": "false", "introspection.token.claim": "true" }
    }' | kci create "client-scopes/$id/protocol-mappers/models" -r "$REALM" -f - >/dev/null
    echo "  added audience mapper to $name"
  fi
}
ensure_scope "maintenance:read"  "Read your JAG properties and scheduled maintenance"
ensure_scope "maintenance:write" "Add and update scheduled maintenance in JAG"

# ── 2. jag-mcp: confidential, token exchange only ────────────────────────────
MCP_JSON=$(jq -n '{
  clientId: "jag-mcp", name: "JAG connector for Claude (token exchange)",
  description: "Used only by jag-api/src/mcp to swap Claude tokens for API tokens. The API limits its tokens to scheduled-maintenance routes.",
  enabled: true, protocol: "openid-connect", publicClient: false, clientAuthenticatorType: "client-secret",
  standardFlowEnabled: false, implicitFlowEnabled: false, directAccessGrantsEnabled: false,
  serviceAccountsEnabled: false, frontchannelLogout: false,
  attributes: { "standard.token.exchange.enabled": "true" }
}')
MCP_ID=$(client_id jag-mcp)
if [[ -z "$MCP_ID" ]]; then
  echo "$MCP_JSON" | kci create clients -r "$REALM" -f - >/dev/null
  MCP_ID=$(client_id jag-mcp)
  echo "created client jag-mcp"
else
  echo "$MCP_JSON" | kci update "clients/$MCP_ID" -r "$REALM" -f - >/dev/null
  echo "client jag-mcp exists (settings re-applied)"
fi
SECRET=$(kc get "clients/$MCP_ID/client-secret" -r "$REALM" | jq -r '.value // empty')
if [[ -z "$SECRET" ]]; then
  kc create "clients/$MCP_ID/client-secret" -r "$REALM" >/dev/null
  SECRET=$(kc get "clients/$MCP_ID/client-secret" -r "$REALM" | jq -r '.value')
fi
CURRENT=$(get_env MCP_CLIENT_SECRET || true)
if [[ "$CURRENT" != "$SECRET" ]]; then
  cp -p "$ENV_FILE" "$ENV_FILE.bak-mcp-$(date +%Y%m%d%H%M%S)"
  [[ "$(tail -c1 "$ENV_FILE" | od -An -c | tr -d ' ')" == '\n' ]] || echo >> "$ENV_FILE"
  sed -i '/^MCP_CLIENT_SECRET=/d' "$ENV_FILE"
  printf 'MCP_CLIENT_SECRET=%s\n' "$SECRET" >> "$ENV_FILE"
  echo "MCP_CLIENT_SECRET written to $ENV_FILE (length ${#SECRET})"
else
  echo "MCP_CLIENT_SECRET already current in $ENV_FILE"
fi
unset SECRET CURRENT

# ── 3. claude-connector: public, PKCE, Claude's callback only ────────────────
CC_JSON=$(jq -n --argjson r "$CLAUDE_REDIRECTS" '{
  clientId: "claude-connector", name: "Claude (JAG connector)",
  description: "Claude custom connector sign-in. Its tokens are refused by the JAG API; jag-api/src/mcp exchanges them.",
  enabled: true, protocol: "openid-connect", publicClient: true,
  standardFlowEnabled: true, implicitFlowEnabled: false, directAccessGrantsEnabled: false,
  serviceAccountsEnabled: false, consentRequired: true, fullScopeAllowed: false,
  redirectUris: $r, webOrigins: [], frontchannelLogout: false,
  attributes: { "pkce.code.challenge.method": "S256", "post.logout.redirect.uris": "", "oauth2.device.authorization.grant.enabled": "false" }
}')
CC_ID=$(client_id claude-connector)
if [[ -z "$CC_ID" ]]; then
  echo "$CC_JSON" | kci create clients -r "$REALM" -f - >/dev/null
  CC_ID=$(client_id claude-connector)
  echo "created client claude-connector"
else
  echo "$CC_JSON" | kci update "clients/$CC_ID" -r "$REALM" -f - >/dev/null
  echo "client claude-connector exists (settings re-applied)"
fi
for s in "maintenance:read" "maintenance:write"; do
  sid=$(scope_id "$s")
  kc update "clients/$CC_ID/optional-client-scopes/$sid" -r "$REALM" >/dev/null
done
echo "claude-connector optional scopes: $(kc get "clients/$CC_ID/optional-client-scopes" -r "$REALM" | jq -r '[.[].name] | join(", ")')"

# ── 4. Cloudflare DNS for mcp.jagcorporate.com ───────────────────────────────
if [[ -n "$CF_TOKEN" ]]; then
  CF=https://api.cloudflare.com/client/v4
  AUTH=(-H "Authorization: Bearer $CF_TOKEN" -H "Content-Type: application/json")
  ZONE=$(curl -sf --max-time 20 "${AUTH[@]}" "$CF/zones?name=jagcorporate.com" | jq -r '.result[0].id')
  if [[ -n "$ZONE" && "$ZONE" != null ]]; then
    HAVE=$(curl -sf --max-time 20 "${AUTH[@]}" "$CF/zones/$ZONE/dns_records?name=mcp.jagcorporate.com" | jq -r '.result | length')
    if [[ "$HAVE" == 0 ]]; then
      SRC=$(curl -sf --max-time 20 "${AUTH[@]}" "$CF/zones/$ZONE/dns_records?name=api.jagcorporate.com" | jq -c '.result[0] | {type, content, proxied}')
      jq -n --argjson s "$SRC" '$s + {name: "mcp.jagcorporate.com", ttl: 1, comment: "JAG connector for Claude (MCP)"}' \
        | curl -sf --max-time 20 "${AUTH[@]}" -X POST "$CF/zones/$ZONE/dns_records" --data @- \
        | jq -r '"DNS: created \(.result.type) mcp.jagcorporate.com proxied=\(.result.proxied)"'
    else
      echo "DNS: mcp.jagcorporate.com already exists"
    fi
  else
    echo "DNS: could not find zone jagcorporate.com with this token — add the record by hand" >&2
  fi
else
  echo "DNS: CLOUDFLARE_API_TOKEN not set — add a proxied A record mcp.jagcorporate.com like api.jagcorporate.com" >&2
fi

echo "Done. To turn the connector on: set MCP_ENABLED=true in $ENV_FILE, then"
echo "  cd /opt/jag/jag-infra && docker compose up -d --force-recreate api && docker compose restart caddy"
