---
title: Providers on a self-hosted server
nav: Providers
description: Set up E2B, Daytona, Vercel, Boat, exe.dev, Modal, Blaxel, Namespace, ComputeSDK, boxd, InstaBox or AWS on a self-hosted Gitterm server, with the admin fields, webhooks and images each provider needs.
---

On a self-hosted Gitterm server, an admin adds each provider once, in **Admin → Cloud providers**. Users then pick from the enabled providers for sandboxes and cloud workspaces, and the server's provider account pays. The general steps are in [Enable a provider](/docs/self-hosting/overview#enable-a-provider); this page has what each provider needs.

To use a provider with your own key, without running a server, see its page under [Providers](/docs/sandboxes/providers).

| Provider                  | Sandboxes | Cloud workspaces   | Webhook  |
| ------------------------- | --------- | ------------------ | -------- |
| [E2B](#e2b)               | Yes       | Yes                | Required |
| [Daytona](#daytona)       | Yes       | Yes                | Optional |
| [Vercel](#vercel)         | Yes       | Yes                | No       |
| [Boat](#boat)             | Yes       | Yes                | Optional |
| [exe.dev](#exedev)        | Yes       | Yes                | No       |
| [Modal](#modal)           | Yes       | No, it can't pause | No       |
| [Blaxel](#blaxel)         | Yes       | Yes                | No       |
| [Namespace](#namespace)   | Yes       | No, it can't pause | No       |
| [ComputeSDK](#computesdk) | Yes       | No, it can't pause | No       |
| [boxd](#boxd)             | Yes       | Yes                | No       |
| [InstaBox](#instabox)     | Yes       | Yes                | No       |
| [AWS](#aws)               | Yes       | Yes                | No       |

Webhooks go to the listener through the proxy: `<PUBLIC_URL>/listener/trpc/<provider>.handleWebhook`. A provider's page in the admin panel shows the exact URL and events under **Status webhook**.

## E2B

1. In **Admin → Cloud providers**, select **E2B**.
2. Fill in **Credentials and config**:

   | Field              | Required | What it is                                        |
   | ------------------ | -------- | ------------------------------------------------- |
   | **API Key**        | Yes      | An E2B API key for the account that pays          |
   | **Webhook Secret** | Yes      | Any random string; E2B signs its webhooks with it |

3. In the E2B console, add a sandbox lifecycle webhook:

   - URL: `<PUBLIC_URL>/listener/trpc/e2b.handleWebhook`
   - Signature secret: the **Webhook Secret** from step 2
   - Events: `sandbox.lifecycle.paused`, `sandbox.lifecycle.resumed` and `sandbox.lifecycle.killed`

4. Enable the provider.

You should see E2B listed as **Configured**. Users can then pick it for sandboxes (`"provider": "e2b"` on a managed account) and for cloud workspaces.

Each machine size is its own E2B template. The seed uses Gitterm's public templates; to use your own, build them and set the image's E2B `templateId` in the admin panel. See the [E2B provider guide](https://github.com/OpeOginni/gitterm/blob/main/packages/api/src/providers/e2b/README.md).

## Daytona

1. In **Admin → Cloud providers**, select **Daytona**.
2. Fill in **Credentials and config**:

   | Field                      | Required | What it is                                                                             |
   | -------------------------- | -------- | -------------------------------------------------------------------------------------- |
   | **API Key**                | Yes      | A Daytona API key for the organization that pays                                       |
   | **Default Target Region**  | Yes      | `United States` or `Europe`. Every workspace uses it; users can't pick a region        |
   | **Webhook Signing Secret** | No       | Daytona's signing secret for the webhook in step 3. Needed only if you add the webhook |
   | **Tier 3+ organization**   | No       | Turn on only if the Daytona organization is Tier 3 or higher. Off by default           |

3. Optional: in the Daytona dashboard, add a webhook so workspace status updates arrive at once:

   - URL: `<PUBLIC_URL>/listener/trpc/daytona.handleWebhook`
   - Events: `sandbox.created` and `sandbox.state.updated`
   - Copy Daytona's signing secret into **Webhook Signing Secret**. Without it, webhooks are rejected.

4. Enable the provider.

You should see Daytona listed as **Configured**. Users can then pick it for sandboxes (`"provider": "daytona"` on a managed account) and for cloud workspaces.

Daytona's organization tier decides what a workspace can reach. On Tier 1 and 2, a sandbox can reach only Daytona's essential services (GitHub, npm, PyPI and others), not your Gitterm server. Workspaces still run, and setup status is polled instead. The `gitterm` CLI inside the workspace doesn't work, and OpenCode workspaces with a ChatGPT, OpenCode console or SuperGrok subscription can't be created. On Tier 3 and higher, turn on **Tier 3+ organization** and everything works.

The seed adds `micro` to `xlarge` machines, and macOS, Windows and GPU machines. `large` and `xlarge` are above Daytona's usual limit of 4 vCPU per sandbox, so turn them off unless Daytona raised yours. The specialty machines need the matching access on your Daytona organization. See the [Daytona provider guide](https://github.com/OpeOginni/gitterm/blob/main/packages/api/src/providers/daytona/README.md).

## Vercel

1. In **Admin → Cloud providers**, select **Vercel Sandbox**.
2. Fill in **Credentials and config**:

   | Field          | Required | What it is                                                     |
   | -------------- | -------- | -------------------------------------------------------------- |
   | **API Token**  | Yes      | A Vercel access token with access to the team and project      |
   | **Team ID**    | Yes      | The Vercel team ID, `team_…`                                   |
   | **Project ID** | Yes      | The Vercel project ID, `prj_…`. Every sandbox is created in it |

3. Enable the provider. Vercel needs no webhook.

You should see Vercel Sandbox listed as **Configured**. Users can then pick it for sandboxes (`"provider": "vercel"` on a managed account) and for cloud workspaces.

The seed adds `micro` to `2xlarge` machines. A size above your Vercel plan's vCPU limit fails to start. The seeded agents run on Vercel's Node runtimes and install the agent when a workspace starts. For faster starts, give an agent image a custom image from Vercel Container Registry. See the [Vercel provider guide](https://github.com/OpeOginni/gitterm/blob/main/packages/api/src/providers/vercel/README.md).

## Boat

1. In **Admin → Cloud providers**, select **Boat**.
2. Fill in **Credentials and config**:

   | Field                      | Required | What it is                                                                       |
   | -------------------------- | -------- | -------------------------------------------------------------------------------- |
   | **Boat API key**           | Yes      | A Boat API key for the account that pays                                         |
   | **Webhook Signing Secret** | No       | The `whsec_` secret of the webhook in step 3. Needed only if you add the webhook |

3. Optional: in the Boat dashboard, add a webhook so workspace status updates arrive at once:

   - URL: `<PUBLIC_URL>/listener/trpc/boat.handleWebhook`
   - Events: `Ready`, `Error`, `Archived` and `Hydrated`
   - Boat shows the `whsec_` signing secret once. Copy it into **Webhook Signing Secret**. Without it, webhooks are rejected.

4. Enable the provider.

You should see Boat listed as **Configured**. Users can then pick it for sandboxes (`"provider": "boat"` on a managed account) and for cloud workspaces.

The seed adds `small` to `xlarge` machines. Boat runs its own VM images, not Docker images, so each agent is installed by setup commands when a workspace starts. The workspace is ready once the install finishes. See the [Boat provider guide](https://github.com/OpeOginni/gitterm/blob/main/packages/api/src/providers/boat/README.md).

## exe.dev

1. Make a token for the exe.dev account that pays. It needs the commands `new`, `rm`, `pause`, `resume`, `ssh`, `ls`, `ssh-key generate-api-key`, `ssh-key list` and `ssh-key remove`. Give it an expiry.
2. In **Admin → Cloud providers**, select **exe.dev**.
3. Fill in **Credentials and config**:

   | Field                    | Required | What it is                    |
   | ------------------------ | -------- | ----------------------------- |
   | **Automation API Token** | Yes      | The exe.dev token from step 1 |

4. Enable the provider. exe.dev needs no webhook.

You should see exe.dev listed as **Configured**. Users can then pick it for sandboxes (`"provider": "exedev"` on a managed account) and for cloud workspaces.

Each agent image enabled for exe.dev sets its VM image and size under `providerMetadata.exedev`. See the [exe.dev provider guide](https://github.com/OpeOginni/gitterm/blob/main/packages/api/src/providers/exedev/README.md).

## Modal

Modal can't pause a sandbox, so a Gitterm server runs sandboxes on it but not cloud workspaces.

1. Make a token for the Modal workspace that pays, with `modal token new`.
2. In **Admin → Cloud providers**, select **Modal**.
3. Fill in **Credentials and config**:

   | Field            | Required | What it is                                        |
   | ---------------- | -------- | ------------------------------------------------- |
   | **Token ID**     | Yes      | The token id (`ak-…`)                             |
   | **Token Secret** | Yes      | The token secret (`as-…`)                         |
   | **Environment**  | No       | A Modal environment; the token's default if empty |

4. Enable the provider. Modal needs no webhook.

You should see Modal listed as **Configured**. Users can then pick it for sandboxes (`"provider": "modal"` on a managed account). It isn't offered for cloud workspaces.

The seed adds `micro` to `2xlarge` machines, Windows Server 2025 from `windows-small` to `windows-xlarge`, and every Modal GPU. Users pick one as `machine` when creating a sandbox. See [Machines](/docs/sandboxes/providers#machines).

## Blaxel

1. In **Admin → Cloud providers**, select **Blaxel**.
2. Fill in **Credentials and config**:

   | Field         | Required | What it is                                              |
   | ------------- | -------- | ------------------------------------------------------- |
   | **Workspace** | Yes      | The Blaxel workspace that pays                          |
   | **API Key**   | Yes      | An API key with access to that workspace                |
   | **Region**    | No       | Such as `us-pdx-1` or `eu-fra-1`; Blaxel picks if empty |

3. Enable the provider. Blaxel needs no webhook.

You should see Blaxel listed as **Configured**. Users can then pick it for sandboxes (`"provider": "blaxel"` on a managed account) and for cloud workspaces.

Each machine size sets memory, at 2 GB per vCPU. The seeded agent images install git and the agent on Blaxel's image when a workspace starts, so they need no image of their own.

## Namespace

Namespace can't pause an instance, so a Gitterm server runs sandboxes on it but not cloud workspaces.

1. In **Admin → Cloud providers**, select **Namespace**.
2. Fill in **Credentials and config**:

   | Field                 | Required | What it is                                    |
   | --------------------- | -------- | --------------------------------------------- |
   | **API Token**         | Yes      | A Namespace token, made as in the steps above |
   | **Region (us or eu)** | No       | Namespace API region. Defaults to `us`        |

3. Choose **Save settings**, then turn on **Enabled**. Namespace needs no webhook.

You should see Namespace listed as **Configured**. Users can then pick it for sandboxes (`"provider": "namespace"` on a managed account). It isn't offered for cloud workspaces.

The seed adds `micro` to `2xlarge` machines, and Linux ARM64 from `arm-small` to `arm-large`. Users pick one as `machine` when creating a sandbox. See [Machines](/docs/sandboxes/providers#machines).

## ComputeSDK

ComputeSDK's Sandbox Router places each sandbox on one of many providers through a single API. It can't pause a sandbox, so a Gitterm server runs sandboxes on it but not cloud workspaces. The admin panel marks it **Sandboxes only**.

1. In the [ComputeSDK console](https://platform.computesdk.com), create an organization API key, and add credit or connect the provider keys the router should use.
2. In **Admin → Cloud providers**, select **ComputeSDK**.
3. Fill in **Credentials and config**:

   | Field              | Required | What it is                                                                                                                                                                                                              |
   | ------------------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | **API Key**        | Yes      | The ComputeSDK organization API key                                                                                                                                                                                     |
   | **Provider order** | No       | Leave blank to use the organization's saved routing, ComputeSDK credits included. Providers listed, in order, separated by commas, such as `e2b, daytona`, bypass it and use the organization's connected provider keys |
   | **Image**          | No       | A provider-specific image or template. Defaults to the chosen provider's own                                                                                                                                            |

4. Choose **Save settings**, then turn on **Enabled**. ComputeSDK needs no webhook.

You should see ComputeSDK listed as **Configured**. Users can then pick it for sandboxes (`"provider": "computesdk"` on a managed account). It isn't offered for cloud workspaces, and the default workspace provider can't be set to it.

Each provider behind the router lays out its machine, tools and ports differently, so route sandboxes, in ComputeSDK Settings or with the provider order, to providers you've tried. Choose providers that open ports on demand if users need previews: Modal and Vercel open only the ports declared at creation, so previews don't work on them through the router. The seed adds `micro` to `2xlarge` machines as raw CPU and memory, which every provider understands. An idle ComputeSDK sandbox is deleted, not paused.

## boxd

1. In **Admin → Cloud providers**, select **boxd**.
2. Fill in **Credentials and config**:

   | Field                        | Required | What it is                                                        |
   | ---------------------------- | -------- | ----------------------------------------------------------------- |
   | **API Key**                  | Yes      | A boxd member API key for the organization that pays              |
   | **Region (e.g. fra or nyc)** | No       | Where machines run. Defaults to the cluster's home region         |
   | **Organization**             | No       | Organization slug, name or id. Defaults to the key's organization |
   | **Base URL (self-hosted)**   | No       | Your cluster's endpoint, for self-hosted boxd                     |

3. Choose **Save settings**, then turn on **Enabled**. boxd needs no webhook.

You should see boxd listed as **Configured**. Users can then pick it for sandboxes (`"provider": "boxd"` on a managed account) and for cloud workspaces.

The seed adds `micro` to `large` machines, with 4 GB of memory per vCPU.

## InstaBox

1. In **Admin → Cloud providers**, select **InstaBox**.
2. Fill in **Credentials and config**:

   | Field                                                     | Required | What it is                                                                                                             |
   | --------------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
   | **API Key**                                               | Yes      | An InstaBox API key (`ibk_...`) from [API keys](https://dashboard.instabox.sh/api-keys) for the organization that pays |
   | **Organization ID (optional)**                            | No       | The organization machines are created and billed in. Defaults to the key's organization                                |
   | **Base URL (optional)**                                   | No       | A different InstaBox API endpoint. Defaults to `https://api.instabox.sh`                                               |
   | **Allow macOS boxes (accepts 24-hour minimum Mac lease)** | No       | Turn on to let users start Macs. Off by default                                                                        |
   | **Webhook Signing Secret (optional)**                     | No       | InstaBox `whsec_...` signing secret for syncing idle auto-suspends and external deletes immediately                    |

   The key needs the `machines:read`, `machines:write`, `machines:delete` and `machines:exec` scopes, plus `images:read` and `images:write` for setup snapshots.

3. Choose **Save settings**, then turn on **Enabled**.
4. _(Optional)_ To sync InstaBox auto-suspends, stops, errors, and external deletes immediately on a public deployment, add a webhook endpoint in the InstaBox dashboard:
   - URL: `<PUBLIC_URL>/listener/trpc/instabox.handleWebhook`
   - Events: `sandbox.suspended`, `sandbox.stopped`, `sandbox.deleted`, `sandbox.error`
   - Copy the `whsec_...` signing secret shown once into **Webhook Signing Secret (optional)** and save.

You should see InstaBox listed as **Configured**. Users can then pick it for sandboxes (`"provider": "instabox"` on a managed account) and for cloud workspaces.

The seed adds these machines. All but `medium`, `android` and `omarchy` need a paid InstaBox plan:

- **`small` to `2xlarge`**: Linux microVMs. `medium` is the default.
- **`windows-medium` to `windows-xlarge`**: Windows Server 2025, for sandboxes only.
- **GPUs**: every InstaBox GPU, for sandboxes only.
- **`android` and `omarchy`**: Linux with Android 14, and Arch Linux with the Omarchy desktop.
- **`mac`**: a dedicated Mac with 24 GiB memory, 256 GiB disk and Xcode CLT. Needs an InstaBox Pro plan or higher and **Allow macOS boxes**.

> [!WARNING]
> InstaBox leases each Mac for at least 24 hours and bills the whole lease, even if the workspace or sandbox is stopped or deleted sooner. With **Allow macOS boxes** off, starting a Mac fails instead of leasing one. Turn it on only if users may run up that cost.

On a Mac the project lives in `/Users/Shared/gitterm`, and pausing stops the machine and keeps its files. Linux machines suspend and keep memory and running processes.

## AWS

AWS runs cloud workspaces and sandboxes as ECS Fargate tasks behind a shared load balancer, on the server's own AWS account. It works only through a self-hosted server: there is no own-key mode, and the SDK's direct mode doesn't support it. Each AWS region is its own provider.

#### Get AWS credentials

Gitterm needs control-plane credentials: an IAM user's access key that can manage ECS, the load balancer, EFS and CloudFormation. Workspaces never get these; they get temporary credentials from their ECS task role.

1. In Gitterm, add the region first (step 1 under [Add a region](#add-a-region)), then open its **Setup & IAM policy** section.
2. Enter your 12-digit AWS account ID and copy or download the generated policy. It is scoped to that region, its CloudFormation stack and the selected task role.
3. In the AWS IAM console, create a dedicated IAM user without console access. Never use root credentials.
4. Create a customer-managed policy from the generated JSON and attach it to the user.
5. Create an access key for "an application running outside AWS" and copy the key ID and secret.

Changing the region or task role changes the policy: generate it again and update the attached one. After upgrading Gitterm, do the same and choose **Apply** again, because new releases can need new permissions. A missing permission fails workspace creation with `AWS denied <action>`.

#### Add a region

AWS isn't listed with the other providers. Each AWS region is its own provider, with its own ECS cluster, load balancer and EFS. The quick path below lets Gitterm create all of that with CloudFormation.

Before you start, the region needs a default VPC with public subnets in at least two availability zones, and you need the IAM user from [Get AWS credentials](#get-aws-credentials).

1. In **Admin → Cloud providers**, under **AWS regions**, choose **Add region**. Pick the region, keep or change the display label, and create it.
2. Open the new provider and fill in **Credentials**:

   | Field                 | Required | What it is                                                                                                                                |
   | --------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
   | **Access Key ID**     | Yes      | The IAM user's access key ID                                                                                                              |
   | **Secret Access Key** | Yes      | The IAM user's secret access key                                                                                                          |
   | **Default Region**    | Yes      | Filled in from the region you added                                                                                                       |
   | **Task role**         | Yes      | **Create new role** with a name starting `gitterm-task-` (suggested: `gitterm-task-<region>`), or **Use existing role** with its full ARN |
   | **Allow Public SSH**  | No       | Lets editors reach tasks over SSH. On by default                                                                                          |

3. Choose **Provision**.

   Gitterm creates a CloudFormation stack named `gitterm-<region>` with the ECS cluster, an internet-facing load balancer with an HTTP listener on port 80, security groups, the task execution role, a CloudWatch log group (`/gitterm/workspaces`) and an EFS file system. It saves the resulting ARNs and IDs into the provider's settings and enables it.

4. Attach the permissions your workspaces need to the task role in IAM, such as S3 or Bedrock. Gitterm gives it only read access to its own policies, so the agent can explain what it may do. **View role permissions** shows that baseline policy, with optional add-ons, to copy into IAM.

You should see the stack name next to **Stack**, and the region listed as **Configured**. Users can then pick AWS for cloud workspaces and sandboxes (`"provider": "aws"` on a managed account). AWS needs no webhook.

AWS sandboxes sign their commands with a key derived from `ENCRYPTION_MASTER_KEY` (or `BETTER_AUTH_SECRET` when it isn't set). Set `ENCRYPTION_MASTER_KEY` so the key stays the same. See [Configuration](/docs/self-hosting/configuration).

To wire up the cluster, networking, roles and load balancer yourself instead, fill in every field by hand: ECS cluster ARN, VPC ID, subnet IDs, security group IDs, load balancer listener ARN and base URL, and the task execution and task role ARNs, plus an optional EFS file system and log group. See the [AWS provider guide](https://github.com/OpeOginni/gitterm/blob/main/packages/api/src/providers/aws/README.md) for the full field list, the IAM policy and how cleanup works.

#### Access profiles

An access profile is another task role users can pick when creating a workspace, for example one with S3 access for a data team. Under **AWS access profiles** in the provider, give it a name and description, create or import its role, and choose **Add for all users**. Every user of the provider can pick every profile, so add only roles you mean to share. Add each profile role's exact ARN to the IAM user's policy too. Removing a profile only stops new selections; it doesn't delete the role or change running workspaces.

#### Reset and delete

**Reset** rebuilds the stack and keeps the provider, its credentials and profiles. **Delete** removes the stack, the provider and its credentials. Both delete the shared EFS file system with its data and the CloudWatch logs, and both keep the task role in IAM. Gitterm refuses while the provider has any workspace that isn't terminated, paused ones included.

#### Use AWS from agents and the SDK

Users reach AWS through a managed account on the server. In `~/.config/gitterm/sandbox.json` (or under `sandbox` in the OpenCode plugin options), after `gitterm login --server https://gitterm.example.com/api`:

```json
{ "serverUrl": "https://gitterm.example.com/api", "provider": "aws" }
```

Leave `provider` out if AWS is the server's only or preferred provider. For cloud workspaces, `providerId` picks the region's provider and `accessProfile` one of its [access profiles](#access-profiles); `client.catalog.workspaceOptions()` lists both:

```ts
import { createGittermClient } from "@gitterm/sdk";

const client = createGittermClient({ serverUrl: "https://gitterm.example.com/api" });

const { workspace } = await client.workspaces.create({
  repo: "https://github.com/acme/product",
  provider: { type: "aws", providerId: "<provider id>", accessProfile: "<profile id>" },
  persistent: true,
});
```

`persistent: true` keeps `/workspace` across a pause, on EFS.

#### Things to know about AWS

- The quick setup's load balancer serves plain HTTP. Gitterm proxies every request to it with a routing header that is not a secret. Don't expose sensitive apps without their own authentication.
- Previews are always private. Port 8080 is reserved for the command server in AWS sandboxes. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- Pausing scales the task to zero. A sandbox loses its files and processes; sync again after it resumes. A workspace keeps `/workspace` only with persistent storage.
- Terminating shows as done right away. The ECS service, load balancer rules and EFS access point are removed in the background, and a cleanup sweep retries anything left over.
- The default images don't include the AWS CLI. For workspaces that need it, the guide explains how to register Gitterm's AWS image.

## Related

- [Self-hosting overview](/docs/self-hosting/overview)
- [Configuration](/docs/self-hosting/configuration)
- [Compare providers](/docs/sandboxes/providers)
