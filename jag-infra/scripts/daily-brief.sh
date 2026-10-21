#!/usr/bin/env bash
# JAG — Owner morning brief over WhatsApp
#
# Runs daily at 11:00 UTC (07:00 TT). Calls POST /daily-brief/send, which counts
# the same "Needs you" items the web Home screen shows (late rent, payment slips
# to confirm, WhatsApp approvals, P1/P2 repairs, expenses to approve / drafts,
# leases ending ≤60 days, insurance renewals) and sends them to JAG_OWNER_PHONE
# using template jag_owner_daily_brief. Quiet days (nothing to act on) send
# nothing — the API decides that, not this script.
#
# ── SETUP (run once) ──────────────────────────────────────────────────────────
#   sudo touch /var/log/jag-daily-brief.log && sudo chown ubuntu:ubuntu /var/log/jag-daily-brief.log
#   (crontab -l 2>/dev/null; echo "0 11 * * * . /opt/jag/jag-infra/.cron-secrets && bash /opt/jag/jag-infra/scripts/daily-brief.sh >> /var/log/jag-daily-brief.log 2>&1") | crontab -
#
# ── MANUAL RUN ───────────────────────────────────────────────────────────────
#   . /opt/jag/jag-infra/.cron-secrets && bash /opt/jag/jag-infra/scripts/daily-brief.sh
#   FORCE=true …   sends even when there is nothing to act on (for testing)

set -euo pipefail

KC_URL="https://auth.jagcorporate.com/realms/jag/protocol/openid-connect/token"
# jag-cron-service client_credentials — never ROPC against Robert's account
# (see docs/ops-scripts.md "Auth pattern").
KC_CLIENT_ID="jag-cron-service"
KC_CLIENT_SECRET="${KC_CRON_CLIENT_SECRET:?KC_CRON_CLIENT_SECRET is required}"
API_BASE="${JAG_API_URL:-https://api.jagcorporate.com/api/v1}"
FORCE="${FORCE:-false}"

log() {
  local action="$1" severity="$2"; shift 2
  printf '{"timestamp":"%s","entity":"OWNER_BRIEF","action":"%s","severity":"%s"%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$action" "$severity" "${*:+,$*}"
}

command -v jq &>/dev/null || { log "preflight_fail" "ERROR" '"reason":"jq not found"'; exit 1; }

log "start" "INFO"

TOKEN=$(curl -sf --max-time 15 -X POST "$KC_URL" \
  -d "grant_type=client_credentials&client_id=$KC_CLIENT_ID&client_secret=$KC_CLIENT_SECRET" \
  | jq -r '.access_token') || true

if [[ -z "$TOKEN" || "$TOKEN" == "null" ]]; then
  log "auth_fail" "ERROR" '"reason":"failed to obtain token"'
  exit 1
fi

RESPONSE=$(curl -s --max-time 60 -X POST "$API_BASE/daily-brief/send" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "{\"force\":$FORCE}") || true

if [[ -z "$RESPONSE" ]]; then
  log "api_fail" "ERROR" '"reason":"no response from API"'
  exit 1
fi

SUCCESS=$(echo "$RESPONSE" | jq -r '.success // false')
if [[ "$SUCCESS" != "true" ]]; then
  log "api_error" "ERROR" "\"response\":$(echo "$RESPONSE" | jq -c '.')"
  exit 1
fi

SENT=$(echo "$RESPONSE" | jq -r '.data.sent')
VIA=$(echo "$RESPONSE" | jq -r '.data.via // "none"')
SEV="INFO"
[[ "$VIA" == "text" ]] && SEV="WARN"   # template not usable (yet) — text only reaches him inside Meta's 24h window
log "complete" "$SEV" "\"sent\":$SENT,\"via\":\"$VIA\""
