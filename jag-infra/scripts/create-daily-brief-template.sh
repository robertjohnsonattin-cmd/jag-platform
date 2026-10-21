#!/usr/bin/env bash
# ONE-TIME — submit WhatsApp template `jag_owner_daily_brief` to Meta for approval.
#
# Run on the VM (needs WHATSAPP_ACCESS_TOKEN from the compose .env):
#   bash /opt/jag/jag-infra/scripts/create-daily-brief-template.sh
#
# The 8 {{n}} variables MUST stay in the order jag-api/src/lib/owner-brief.ts
# → briefTemplateParams() produces them. Meta rules this text respects: no
# variable first or last in the body; no newlines inside variables.
#
# HARD RULE (see memory/project_whatsapp_business_registration): never DELETE
# this template while it is PENDING — that locks the name for hours. To change
# the wording later, wait for APPROVED/REJECTED and EDIT it instead.
#
# Check status:
#   curl -s "https://graph.facebook.com/v19.0/$WABA_ID/message_templates?name=jag_owner_daily_brief&fields=name,status" \
#     -H "Authorization: Bearer $WHATSAPP_ACCESS_TOKEN"

set -euo pipefail

ENV_FILE="${ENV_FILE:-/opt/jag/jag-infra/.env}"
WABA_ID="${WABA_ID:-1345040596988860}"
TOKEN="${WHATSAPP_ACCESS_TOKEN:-$(grep -E '^WHATSAPP_ACCESS_TOKEN=' "$ENV_FILE" | cut -d= -f2- | tr -d '"')}"
[[ -n "$TOKEN" ]] || { echo "WHATSAPP_ACCESS_TOKEN not found in $ENV_FILE" >&2; exit 1; }

BODY='Good morning. Your JAG brief for {{1}}:

Rent late: {{2}}
Payment slips to confirm: {{3}}
WhatsApp messages awaiting your OK: {{4}}
Urgent repairs (P1/P2): {{5}}
Expenses: {{6}}
Leases ending within 60 days: {{7}}
Insurance renewals due: {{8}}

Open JAG to deal with these: jagcorporate.com'

PAYLOAD=$(jq -n --arg body "$BODY" '{
  name: "jag_owner_daily_brief",
  language: "en_US",
  category: "UTILITY",
  components: [{
    type: "BODY",
    text: $body,
    example: { body_text: [["Wed, 21 Oct", "2 (TT$8,300)", "1", "2", "0", "1 to approve, 3 drafts", "1", "0"]] }
  }]
}')

curl -s -X POST "https://graph.facebook.com/v19.0/$WABA_ID/message_templates" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d "$PAYLOAD" | jq .
