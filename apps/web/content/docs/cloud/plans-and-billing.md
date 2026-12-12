---
title: Plans and billing
description: How prepaid credits and compute usage work on managed Gitterm, what buying credits unlocks, and what self-hosted deployments get.
---

This page explains what you pay for on managed Gitterm and how compute is counted. Read it when you buy credits or want to keep usage down. For machine rates and credit packs, see [Pricing](/pricing).

On managed Gitterm you buy credits and spend them on the compute your workspaces and managed sandboxes use. There is no subscription. Model usage is billed by your model provider: workspaces run on your own keys, and Gitterm adds no markup.

Self-hosted deployments have no credits or quotas, and every feature is unlocked. See [Self-hosting](/docs/self-hosting/overview).

## Credits

- Every account starts with $3 of free credit.
- Credit packs are $10, $25 or $50, paid once through Polar. Tax is added at checkout where it applies, and the full pack amount is credited.
- Credits never expire.
- A refunded pack takes its amount back off your balance.

## How compute is counted

- A usage session runs while a workspace or managed sandbox is running. Pausing ends it.
- Running compute is billed by the second at its machine's hourly rate. Bigger machines use credit faster.
- Paused time costs nothing.
- Managed sandboxes count the same way as workspaces, at the machine they run on. [Direct sandboxes](/docs/sandboxes/setup) are billed by your own provider account instead.

To keep usage down, let idle workspaces pause and terminate the ones you're done with. See [Lifecycle](/docs/workspaces/lifecycle).

## What buying credits unlocks

|                                                    | Free (signup credit only) | After buying credits   |
| -------------------------------------------------- | ------------------------- | ---------------------- |
| Providers                                          | E2B, Boat and Gitterm     | Every enabled provider |
| Machine sizes                                      | Smallest                  | Any                    |
| Workspaces kept (running, pending or paused)       | 2                         | 15                     |
| Persistent storage where optional                  | No                        | Yes                    |
| Custom subdomain                                   | No                        | Yes                    |
| Keep running when idle                             | No                        | Yes                    |
| Idle time before pausing                           | 10 minutes                | 30 minutes             |
| Paused workspaces kept for                         | 2 days                    | 15 days                |
| [Snapshots](/docs/sandboxes/setup#setup-snapshots) | No                        | 20                     |

Snapshots cover both sandbox setup snapshots and [project snapshots](/docs/workspaces/move-a-session#start-from-a-project-snapshot) of cloud workspaces. Managed sandboxes count toward the workspace limit. A paused workspace is deleted when its retention period ends.

## When credit runs out

- Running workspaces and sandboxes pause and keep their files. New ones won't start.
- A workspace won't start when your balance can't cover about 15 minutes of its machine.
- You get an email at 75% and 90% of your credit used, and when it runs out.
- Buy credits and resume where you left off.

Running out pauses workspaces even when **Keep running when idle** is on.

## Manage your credits

Open **Settings → Account** in the dashboard. Under **Usage** and **Plan and billing** you can see your balance and the hourly cost of what is running now, buy a credit pack, and open **Receipts** for past purchases.

`gitterm auth status` in the CLI and `client.auth.status()` in the SDK also show your plan.

## Related

- [Lifecycle](/docs/workspaces/lifecycle)
- [Cloud workspaces](/docs/workspaces/overview)
- [Sandboxes overview](/docs/sandboxes/overview)
