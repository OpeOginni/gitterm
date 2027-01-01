---
"@gitterm/cli": patch
"@gitterm/sdk": patch
"@gitterm/opencode": patch
---

Files synced to a sandbox get a current date instead of 1970, so `cargo` and `make` there notice an edit instead of testing the previous build.
