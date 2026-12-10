---
"@a2x/sdk": patch
---

Fix `A2XClient.sendMessage()` throwing on A2A v1.0 task and message responses. Direct replies are available in the returned task's `status.message` for both v1.0 and v0.3 agents.
