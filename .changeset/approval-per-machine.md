---
"@gitterm/sdk": minor
"@gitterm/cli": minor
"@gitterm/opencode": patch
---

"Always" now approves one sandbox machine in a project, not every machine. After you approve the default machine, a GPU or any other named machine asks again, also when a setup snapshot starts on it. A snapshot whose machine isn't known is approved on its own. Approving an upload no longer approves creating sandboxes. An "Always" you gave before covers default machines only.

`gitterm sandbox list` and the agents' sandbox lists show the machine a sandbox was created on. In the SDK, `approveProject` takes what to approve, `projectApproves` checks it, and `projectSettings().approvals` lists it. `ACCOUNT_DEFAULT` (`@default`) stands for an account's default machine there and on sandbox records. `approvals` replaces the `approved` boolean, also in `gitterm project --json`.
