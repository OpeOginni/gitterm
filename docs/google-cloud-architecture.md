# Google Cloud integration

```mermaid
flowchart LR
    User["Browser / CLI / SDK"]
    API["GitTerm API and worker"]
    Proxy["GitTerm preview proxy"]
    GCE["Compute Engine API"]
    subgraph VPC["Customer project · private subnet · configured zone"]
      subgraph VM["One VM per sandbox · no external IP or service account"]
        Exec["Command and preview service · TCP 39087"]
        Runtime["Non-root Node / agent runtime"]
        Disk[("Persistent boot disk")]
      end
      NAT["Cloud NAT"]
    end
    Internet["Git / packages / models / MCP"]
    User -->|"Create, pause, resume, delete"| API
    User -->|"Open workspace or port"| Proxy
    Proxy -->|"Authorize route"| API
    API -->|"ADC: Compute Engine lifecycle"| GCE
    GCE -->|"Provision or suspend"| VM
    API -->|"Private VPC: exec and files"| Exec
    Proxy -->|"Private VPC: scoped preview token + port"| Exec
    Exec -->|"Commands or loopback HTTP / WebSocket"| Runtime
    Runtime --- Disk
    Runtime --> NAT --> Internet
```

The deployment uses its own Google ADC identity. A sandbox VM has no Google
identity, public IP or inbound SSH rule. The guest command service has separate
per-sandbox command and preview tokens; a browser preview cannot call the command
API. Raw guest traffic is HTTP inside the trusted VPC, so do not route it over the
public internet. HTTPS and browser authentication terminate at the GitTerm proxy.
The packaged proxy must be upgraded with the server so it forwards the two
internal preview headers after authentication.

See the [self-host setup guide](../apps/web/content/docs/self-hosting/google-cloud.md)
and the [pilot research](google-cloud-sandboxes.md). The first release does not
advertise snapshots or native hard expiry. GitTerm's existing idle and termination
workers own lifecycle policy; Compute Engine owns the lifecycle operations.

## Setup and launch UI

These screenshots show a local self-hosted installation with example project
settings. They do not show a provisioned Google Cloud VM.

| Provider setup                                             | Workspace launch                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| ![Google Cloud admin setup](images/google-cloud/setup.jpg) | ![Google Cloud selected in the new workspace form](images/google-cloud/create-workspace.jpg) |

[Mobile setup](images/google-cloud/setup-mobile.jpg) ·
[Mobile workspace launch](images/google-cloud/create-workspace-mobile.jpg)

## Live staging check

In a disposable project, configure and enable the provider, then run the existing
[workspace smoke](provider-testing.md) via `bun run test:providers --provider gcp`.
For plain sandboxes, run the [sandbox smoke](smoke-tests.md) using a GitTerm-backed
entry with `"provider": "gcp"`. Confirm a suspended VM keeps an in-memory counter
and files, its private IP and GitTerm preview routes still work after resume, and
terminating the sandbox removes both the VM and boot disk. Check that a sandbox
cannot contact cloud metadata, a peer sandbox or the GitTerm internal service.
