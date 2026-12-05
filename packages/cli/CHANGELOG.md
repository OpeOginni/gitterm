# @gitterm/cli

## 0.6.1

### Patch Changes

- 74b7b48: `gitterm setup` offers to install the `gitterm` command when it isn't on PATH, and the skills and Pi extension run `npx -y @gitterm/cli@latest` when it isn't, so npx no longer reuses an old copy.

## 0.6.0

### Minor Changes

- 079040b: Report when a restarted workspace started from disk, and add `workspaces.restart(ref, { mode: "disk" })` and `gitterm workspace restart --from-disk` for workspaces that can't resume from memory.

## 0.5.2

### Patch Changes

- 2172671: Preserve status colors in workspace lists when status labels have different lengths.
