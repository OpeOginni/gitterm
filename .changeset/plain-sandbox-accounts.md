---
"@gitterm/cli": patch
"@gitterm/sdk": patch
"@gitterm/agent-runtime": patch
---

Sandbox accounts that go through Gitterm are now described as your Gitterm account instead of a plan, since gitterm.dev bills prepaid credits. `gitterm sandbox setup` lists Modal as "Modal" and asks for the token secret by name. Vercel sandbox accounts accept the `node26` runtime, and Daytona's `target` is optional in the SDK's direct mode.
