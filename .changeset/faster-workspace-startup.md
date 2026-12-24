---
"@gitterm/agent-runtime": patch
"@gitterm/sdk": patch
"@gitterm/cli": patch
"@gitterm/opencode": patch
---

Start sandboxes and workspaces significantly faster across managed Gitterm Compute and user-owned / BYOK providers:

- Parallelize workspace provisioning (agent install, git clone, batched file writes, preview registration, and DB recording) with 0.1s readiness polling and fast-fail cleanup.
- Use partial git clones (`--filter=blob:none`) for renewable/public repos, skip redundant `git fetch` round trips, and eliminate the Node cold-start during GitHub auth setup.
- Cache sandbox handles and provider transports (E2B, Daytona, Boat, Vercel, boxd, Blaxel, and direct SDK accounts), add native batch `writeFiles`, and pre-expose Vercel agent ports at creation.
- Reduce API pre-flight latency with short-TTL provider config & commit-identity caching, single-token GitHub validation, default-on project snapshots (including T3Code and Pi), and parallel cold installs.
- Parallelize sandbox source capture and chunked uploads, collapse source upload from 5 provider calls to 2, and reuse `ensureRunning()` runtime details during cloud moves.
