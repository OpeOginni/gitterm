# @gitterm/cli

## 0.7.0

### Minor Changes

- Add `gitterm upgrade` to update the global CLI and refresh integrations and skills for every agent found, without sign-in or provider-setup prompts.

### Patch Changes

- Setup now offers to update an older global GitTerm CLI and updates the GitTerm OpenCode plugin when it is already configured.

## 0.6.3

### Patch Changes

- Include the latest sandbox and Google Cloud provider updates. The OpenCode setup also offers to install GitTerm and uses the latest CLI with npx.

## 0.6.2

### Patch Changes

- 66ec0c2: `gitterm setup` no longer copies the gitterm-cloud and gitterm-sandbox skills into Pi's own skills folder, since Pi already reads them from `~/.agents/skills`. Running setup again removes the old copies, so Pi stops warning about skill name collisions on every start.

## 0.6.1

### Patch Changes

- 74b7b48: `gitterm setup` offers to install the `gitterm` command when it isn't on PATH, and the skills and Pi extension run `npx -y @gitterm/cli@latest` when it isn't, so npx no longer reuses an old copy.

## 0.6.0

### Minor Changes

- 079040b: Report when a restarted workspace started from disk, and add `workspaces.restart(ref, { mode: "disk" })` and `gitterm workspace restart --from-disk` for workspaces that can't resume from memory.

## 0.5.2

### Patch Changes

- 2172671: Preserve status colors in workspace lists when status labels have different lengths.
