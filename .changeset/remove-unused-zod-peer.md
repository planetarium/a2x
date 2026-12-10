---
"@a2x/sdk": patch
---

Remove the unused Zod 3 peer dependency so `npm install @a2x/sdk` succeeds when npm selects Zod 4 for optional integrations.
