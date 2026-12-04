---
description: Inspect or configure the HCode Auto Model Gateway plugin (status, strategy, tier overrides, route preview, provider sync).
---

Use the `model-gateway` MCP tools to fulfill the user's request (`$ARGUMENTS`):

- If no arguments are given (or `status`), call `gateway_status` and present a concise summary of the local endpoint, registration status (`hcode-gateway/auto`), active routing strategy, available candidate models (with tiers and cooldowns), and recent routing decisions.
- If the user asks to change the routing strategy (`smart`, `priority`, `round-robin`) or pin a tier model (`fast`, `balanced`, `strong`, `vision`), call `gateway_set_strategy`.
- If the user wants to test which model would be chosen for a prompt, call `gateway_preview_route`.
- If the user asks to sync or set `auto` as the default model, call `gateway_sync_provider` (with `setAsDefault: true` when requested).
- If the user asks to remove the gateway provider or clear cooldowns, call `gateway_remove_provider` or `gateway_clear_cooldowns`.
