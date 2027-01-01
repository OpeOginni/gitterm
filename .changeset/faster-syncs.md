---
"@gitterm/cli": minor
"@gitterm/sdk": minor
"@gitterm/opencode": patch
---

A sandbox sync sends only the files that changed and still checks the whole project. Starting a command and reading its output take far fewer round trips.

Two syncs to one sandbox at the same time no longer get in each other's way on Ubuntu 26.04, where `mkdir` can't be used as a lock.
