---
"@gitterm/sdk": minor
"@gitterm/cli": minor
"@gitterm/opencode": minor
---

Previews can have a short name, such as "Web app": `sandbox_preview` takes `name` (OpenCode and Pi), `gitterm sandbox preview` takes `--name`, and the SDK's `preview` takes `name`. A preview keeps its name until a new one replaces it; a blank name removes it. The GitTerm Sandboxes panel shows each preview as "Web app :3000", falling back to the first words of the command serving it, or the port alone.
