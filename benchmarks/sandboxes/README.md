# Sandbox provider benchmark

Measures the sandbox providers GitTerm supports, for two jobs:

1. **An agent using the sandbox for its work**: running commands, moving files, and a real
   clone, install, typecheck and test.
2. **Moving a session in and running the agent inside**: installing OpenCode, restoring a
   local checkout, and reaching the agent's API from outside.

Each job has one headline number from a cold start and one from a snapshot. `metrics.ts`
lists every metric and what it means.

Nothing goes through a GitTerm server. `drivers.ts` calls each provider's own SDK or API and
keeps one handle per sandbox, as a program using that provider directly would.

## Equal start

- Every provider boots the same public image, `node:22-bookworm`, where it accepts an image:
  E2B, Daytona and exe.dev. Vercel and Boat only boot their own images, and the results say so.
- Every sandbox is 2 vCPU and 4 GB. The results record what the machine reports.
- Nothing of ours is baked in. Missing tools and the agent are installed during the run and
  timed. Boat's image ships OpenCode; the benchmark installs its own pinned copy anyway.
- E2B cannot boot an image directly, so `prepare` builds a template from the same image.
  Daytona builds the image the first time it is used. That one-time work is recorded as
  `prepareMs` and kept out of cold starts.
- The snapshot numbers come from a snapshot each provider saves after the same setup, booted
  twice. The second boot is measured. The first is recorded as `snap.first_boot_ms`.

## Run

Credentials are read from `scripts/.env`, the file the provider smoke tests use
(`E2B_API_KEY`, `DAYTONA_API_KEY`, `VERCEL_API_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`,
`BOAT_API_KEY`, `EXEDEV_API_TOKEN`). Runs create real sandboxes and snapshots in those
accounts and delete them at the end.

```bash
# Once per account, and again when the base image changes
bun benchmarks/sandboxes/run.ts prepare --provider e2b,daytona

# One sample on one provider, to check it works
bun benchmarks/sandboxes/run.ts run --provider e2b --label "Frankfurt, home fibre"

# The real thing
bun benchmarks/sandboxes/run.ts run --provider all --samples 5 --label "Frankfurt, home fibre"

# Merge runs into one summary
bun benchmarks/sandboxes/run.ts summarize benchmarks/sandboxes/results/2026-*.json --out summary.json
```

`--label` is required. Create calls, command round trips and file transfers include the
network between the runner and the provider, so results from different places do not compare.
`--no-snapshots` skips the snapshot half.

`--provider all` runs every provider that has credentials and names the ones it skipped.
Providers run side by side. A sample takes two to six minutes.

## If a run crashes

Sandboxes and snapshots still alive are listed in `state.json`. Delete them with:

```bash
bun benchmarks/sandboxes/run.ts cleanup
```

exe.dev has no lifetime limit, so do this before walking away. The other providers stop a
forgotten sandbox after 45 minutes, but Vercel, Boat and Daytona keep its disk until deleted.

## Reading the results

- Times are measured by the runner and include the provider's API round trip, because that
  is what an agent waits for.
- A failed step has no number and its reason is under `errors`. A total is only present when
  every part of it was measured.
- CPU and disk numbers vary with the provider's load. Use the median of several samples.
- Not measured: importing the conversation into OpenCode and the first model reply. Both
  depend on the model and on OpenCode, not on the provider.
