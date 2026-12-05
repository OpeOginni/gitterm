---
title: Google Cloud sandboxes
description: Run GitTerm workspaces and plain sandboxes on private Compute Engine VMs in your own project.
nav: Google Cloud
---

Google Cloud runs each GitTerm sandbox on a private Compute Engine VM in the zone you choose. Your Google Cloud project pays for compute, storage and networking. GitTerm does not need a second orchestration service, a public IP on each VM, or a cloud key entered in the dashboard.

## 1. Prepare your project

- **Required:** A Google Cloud project with billing and an IPv4 subnet in your chosen region. The GitTerm server, worker and proxy must be able to reach that subnet over private TCP port `39087`. Use a dedicated sandbox VPC or subnet and make sure no existing allow rule opens that port to other hosts.
- **Required:** Outbound internet access for the sandbox subnet, normally [Cloud NAT](https://cloud.google.com/nat/docs/set-up-manage-network-address-translation). The runtime pulls its base image from Docker Hub through Google's `mirror.gcr.io`, so Docker Hub rate limits don't apply. Git, packages, models, MCP servers, and GitTerm's public workspace API also need to be reachable. The guest uses Google Public DNS and blocks new connections from workspace code to private IPv4 and link-local ranges. If your VPC routes [privately used public IPv4 ranges](https://cloud.google.com/vpc/docs/subnets#valid-ranges), add an egress firewall rule that denies them for the `gitterm-sandbox` tag.
- **Required:** An Application Default Credentials (ADC) identity for the GitTerm **server and worker**. On Google Cloud, attach a service account to the GitTerm host with the `cloud-platform` access scope. Elsewhere, use [Workload Identity Federation](https://cloud.google.com/iam/docs/workload-identity-federation) and mount its ADC configuration into both containers, with `GOOGLE_APPLICATION_CREDENTIALS` pointing at that file. Do not attach this identity to the sandbox VMs. The proxy does not need ADC.

From the GitTerm source checkout, run the setup helper with your values. The fourth argument is the private source CIDR of the GitTerm services as seen by the sandbox VPC. Use a `/32` when they share a single host.

```sh
bash scripts/setup-google-cloud.sh my-gcp-project us-central1-a sandbox-subnet \
  10.10.0.5/32 gitterm@my-gcp-project.iam.gserviceaccount.com
```

The helper enables the Compute Engine API, grants the GitTerm identity a custom sandbox role, and allows the private port for tagged VMs. An IAM condition limits the role to VMs and disks named `gt-…`, so GitTerm can't change other VMs in the project. It assumes the subnet and outbound access already exist. Run it as a Google Cloud administrator. The service account's project can differ from the sandbox project.

Each VM's metadata holds the key for its command service. Anyone who can view instances in the project and reach the subnet can run commands in its sandboxes. Prefer a dedicated sandbox project, or keep Compute viewer access there as narrow as admin access.

## 2. Add Google Cloud to GitTerm

1. In **Admin → Providers**, open **Google Cloud**. If it is missing, update GitTerm and run its database seed.
2. Enter **Google Cloud project ID**, **Compute Engine zone** (for example `us-central1-a`) and **VPC subnet name** (for example `sandbox-subnet`). The zone fixes where all new workspaces on this configuration run. Save and enable the provider.
3. **Optional:** Two machine profiles come preset: **Standard** (default), `e2-standard-2` with 2 vCPU, 8 GiB RAM and a 20 GiB balanced boot disk, and **Large**, `e2-standard-4` with 4 vCPU, 16 GiB RAM and 40 GiB. Edit them or add your own. Machine types must be from the E2, N1, N2, N2D, T2D, C3 or C3D series, which boot from a balanced Persistent Disk. Bare metal types aren't supported, and pause only works up to 208 GB of RAM.

To offer a second project or zone for workspaces, use **Admin → Providers → Add provider** with implementation key `gcp` and a distinct name. Add its own project, zone and subnet. Keep existing provider configurations in place while their workspaces still exist. Plain sandboxes created with `"provider": "gcp"` use the oldest enabled Google Cloud entry.

Create a workspace, select **Google Cloud**, and open your agent once GitTerm marks the workspace running. For a plain sandbox through the CLI, add a GitTerm-backed account to `sandbox.json` (`serverUrl` is your GitTerm API URL, `<PUBLIC_URL>/api` with Docker Compose, and is required if it differs from your existing CLI login; use your existing GitTerm login or API token):

```json
{
  "accounts": {
    "google": { "provider": "gcp", "serverUrl": "https://gitterm.example.com/api" }
  }
}
```

## Lifecycle and limits

Pause uses Compute Engine suspend. GitTerm can also start a stopped VM back from its disk. Workspace files survive a cold start, but only suspend preserves running processes and the runtime environment in memory. If a VM was cold-started, workspace credentials or environment settings may need to be reapplied. Streamed connections can reconnect after a resume. Suspended VMs still incur disk and saved memory storage charges. Deleting a sandbox deletes its VM and boot disk.

GitTerm's worker enforces managed idle and sandbox lifecycle policies; keep it running. If GitTerm is unavailable, inspect resources with the `gitterm_deployment` label in Compute Engine. Do not change the project's zone, replace its linked configuration, or rotate GitTerm's internal API key with active sandboxes; drain them first. GitTerm setup snapshots, direct SDK credentials and SSH editor connections are not available on this provider yet.

Outside the private VPC, use the GitTerm preview URL rather than the VM address. Private browser previews require a GitTerm login. A local proxy that connects directly to the VM also needs access to the VPC.
