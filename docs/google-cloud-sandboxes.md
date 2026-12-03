# Google Cloud sandbox provider: pilot decision

**Recommendation (December 2026):** Start with one on-demand Compute Engine VM per
sandbox as the compatibility baseline. Compare it with GKE Agent Sandbox on Autopilot
if disk-only resume is enough. If workloads need live-process resume _and_ shared
capacity, test Agent Substrate on GKE Standard. Don't commit to an always-on large
host before measuring how many sandboxes are active at once.

## What Google Cloud offers

| Option                                                                                                                    | Fit for GitTerm                                                                                                                                                                                           | Main tradeoff                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Compute Engine](https://docs.cloud.google.com/compute/docs/instances/suspend-resume-instance), VM per sandbox            | Dedicated guest kernel, durable disk, and native suspend that preserves RAM and guest state. No idle vCPU/RAM charge, but disk and saved RAM still cost money.                                            | Boot and resume latency, quotas and zone capacity on resume, and image/bootstrap work. Suspend expires after 60 days; use a supported guest and test network reconnects.                                                                                                                                                                                                           |
| [GKE Agent Sandbox](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/machine-learning/agent-sandbox), gVisor | Stable sandbox identity, persistent disks, private router, and optional warm pools. Autopilot bills for Pod requests; Standard packs workloads onto shared nodes billed by node.                          | Normal suspend deletes the Pod but keeps its persistent volumes. Processes and root overlay are lost. [GKE Pod snapshots](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/agent-sandbox-pod-snapshots) can keep memory and filesystem state, but require supported versions, non-E2 machines and gVisor, not the microVM runtime. External connections must reconnect. |
| [Agent Substrate on GKE](https://docs.cloud.google.com/kubernetes-engine/ai-ml/about-agent-substrate)                     | Closest fit for shared compute with memory resume: an idle actor saves RAM and local files, frees its worker, and can restore on a compatible worker.                                                     | GKE Standard 1.37+, non-E2 workers, storage, and warm capacity to operate. Check region/account eligibility. Google's [egress guidance](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/machine-learning/agent-workloads#substrate-isolation-network) lists limits on outbound WebSocket upgrades and raw TCP; test the actual Git, package, model and MCP paths.    |
| [Cloud Run sandboxes](https://docs.cloud.google.com/run/docs/code-execution) in an instance or worker pool                | Multiple isolated children share a managed parent's CPU and RAM. Custom templates, detached execution, and filesystem archive/fork make this worth an ephemeral-exec experiment.                          | Preview. Snapshots are filesystem overlays, not memory, and omit `/tmp` and mounts. The [sandbox CLI](https://docs.cloud.google.com/run/docs/reference/sandbox-cli) documents no per-child preview ingress. Prove private routing, resource limits, egress isolation, and recovery from parent replacement before offering workspaces.                                             |
| One large Compute Engine host with a sandbox manager                                                                      | gVisor can pack isolated runtimes on a fixed host. A nested microVM runtime needs a [compatible x86 family](https://docs.cloud.google.com/compute/docs/instances/nested-virtualization/overview), not E2. | You own placement, isolation, storage, recovery, and host patching. One host failure affects all its sandboxes. Don't use plain Docker-only isolation for untrusted tenants. Prefer GKE Standard over a bespoke fleet unless the savings justify running it.                                                                                                                       |

Ordinary Cloud Run services and jobs are not Cloud Run sandboxes: services can
replace instances and cap HTTP requests at 60 minutes; jobs run to completion.
A standalone [Cloud Run instance](https://docs.cloud.google.com/run/docs/instances/create-and-manage-instances)
has a stable URL but stopping it discards in-memory and unpersisted state.

## How to integrate

1. **Managed pilot:** Reuse the existing
   [`/v1/sandboxes` Compute API client](../packages/agent-runtime/src/sandbox/gitterm.ts)
   with an isolated staging backend. This checkout has the client, not the service.
   Don't repoint an existing deployment unless its prior handles and snapshots
   still resolve. If users need selectable Google Cloud or BYO projects, add an
   explicit `gcp` `SandboxTransport` via the [provider guide](sandbox-standard.md).
   The current first-party transport is managed-only and private-preview-only.
2. **Runtime and routing:** Boot a pinned Linux runtime image and use a private,
   authenticated exec/file service (reuse GitTerm's command server where it fits).
   Allocate stable sandbox IDs and preview hostnames independent of guest IP. Use
   one authenticated preview routing layer instead of a load balancer per sandbox.
   Keep the control plane's cloud identity out of user code; verify needed egress
   without allowing access to peers, metadata credentials or internal services.
3. **Lifecycle:** Persist labels, operation IDs, expiry, and cleanup state. Keep the
   repo, home, agent history, and job/artifact state on durable storage. On GKE
   disk-only resume, use the existing resume-command mechanism; a PVC doesn't
   preserve root-overlay tool installs. Treat reusable setup snapshots separately
   from live pause. Verify restore to a new sandbox and cleanup of disks, snapshots,
   and routes. SSH editor access isn't part of the shared transport contract.

## Cost hypothesis: Iowa, USD, 730-hour month

On-demand **compute only**, normalized to **2 vCPU / 8 GiB** for comparison,
not a proposed product size. Active hours include boot and time waiting for an idle
timer. Assume three such sandboxes fit on the pooled node after reserve; measure
allocatable capacity rather than assuming it.

| Allocation                                        |     Hourly rate | 100 active sandbox-hours |   1,000 |   2,000 |
| ------------------------------------------------- | --------------: | -----------------------: | ------: | ------: |
| On-demand `e2-standard-2` per sandbox             |          $0.067 |                    $6.70 |  $67.00 | $134.00 |
| GKE Autopilot general-purpose Pod, 2 vCPU / 8 GiB |        $0.12838 |                   $12.84 | $128.38 | $256.76 |
| One always-on `e2-standard-8`                     | $0.268 per node |                  $195.64 | $195.64 | $195.64 |

Sources: [Compute Engine pricing](https://cloud.google.com/compute/vm-instance-pricing),
Iowa rates cross-checked with the [2-vCPU](https://gcloud-compute.com/e2-standard-2.html)
and [8-vCPU](https://gcloud-compute.com/e2-standard-8.html) listings;
[GKE pricing](https://cloud.google.com/kubernetes-engine/pricing) uses
`$0.0445/vCPU-hour + $0.0049225/GiB-hour` for the baseline general-purpose Pod.
Verify the actual ComputeClass and admitted Pod requests. Excludes minimum VM
billing increments, disks, saved RAM, registry, snapshots, NAT, egress, ingress,
logging and controller compute. GKE also charges `$0.10/hr` per cluster before
any billing-account free-tier credit for eligible clusters.

The always-on node crosses the illustrative Pod compute cost at **1,524 active
sandbox-hours/month** (about **70%** occupancy of three slots). It doesn't beat the
per-VM baseline at three slots on these assumptions. Reprice using observed active
concurrency, burst sizes, real sandbox resource use, paused-storage age, and network
spend. Start with no prepaid or warm capacity; add warm slots only if latency
measurements warrant paying for them.

## Staging go/no-go

1. Use a disposable GCP project with billing, least-privilege access, hard sandbox
   count and TTL limits, and budget alerts (alerts don't cap spend). Compare a VM
   and a GKE Pod at the same resource size using the same repo, runtime and region;
   run an existing provider as the control.
2. Run the [workspace smoke](provider-testing.md) and the
   [managed sandbox smoke](smoke-tests.md) with `--snapshots --cli`. Require tests
   for private Git clone, setup, command exit codes, files, CLI, agent run/history,
   MCP before and after resume, repo sync, jobs, artifacts, snapshots, quotas,
   idle timeout and teardown. If BYO is in scope, also run the direct SDK smoke.
3. Check two preview ports and durable markers in both repo and home before and
   after pause. Test an in-memory counter for any memory-preserving backend.
   Check stable routes, HTTP streaming and WebSockets where supported, external
   reconnects, credential and network isolation with two disposable tenants, and
   correct cleanup after controller restart and worker replacement.
4. Measure cold/warm create, resume-to-agent-ready, and burst success at 1, 5 and
   20 concurrent starts. Report p50/p95 against the incumbent, separating cloud
   provisioning from image pulls and repo/agent setup. Compare cost per successful
   workspace session; don't ship with data loss or failures in advertised flows.

**Verified locally:** The agent runtime built and the sandbox, managed-workspace,
and SDK transport tests passed (36 tests). The cost scenarios were calculated
from the listed rates. **Not verified:** This workspace had no Google Cloud
credentials, `gcloud`, or container runtime. No cloud resources were created;
there are no measured GCP latency, cost, or compatibility results yet.
