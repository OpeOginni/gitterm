---
title: Gitterm Cloud
nav: Overview
description: What Gitterm Cloud runs for you, how it compares with your own provider key or a self-hosted server, and how to start.
---

Gitterm Cloud is Gitterm run for you at gitterm.dev. It runs the same open source code you can [host yourself](/docs/self-hosting/overview). This page explains what Cloud does that the other two ways don't, so you can pick one.

## Three ways to run Gitterm

|                                  | Gitterm Cloud                                                                    | Your provider key               | Self-hosted                       |
| -------------------------------- | -------------------------------------------------------------------------------- | ------------------------------- | --------------------------------- |
| Start with                       | `gitterm setup`, or sign in with GitHub                                          | A key from your provider        | Docker Compose or Railway         |
| Provider accounts                | None, Gitterm holds them                                                         | One per provider you use        | Yours, enabled on your server     |
| Who bills you                    | Gitterm, one bill for every provider                                             | Each provider                   | Each provider                     |
| Sandboxes                        | Yes                                                                              | Yes                             | Yes                               |
| Cloud workspaces and `/cloud`    | Yes                                                                              | No, they need a Gitterm server  | Yes                               |
| Sandboxes stopped at their limit | Always                                                                           | Only where the provider does it | Always                            |
| Idle sandboxes pause             | Yes                                                                              | No                              | Yes                               |
| Private previews behind sign-in  | On [supported providers](/docs/sandboxes/jobs-and-previews#previews-by-provider) | No, use the local proxy         | On supported providers            |
| Spending limit                   | One spend limit, set in the dashboard                                            | Per provider, if it offers one  | Per provider                      |
| What you run                     | Nothing                                                                          | Nothing                         | Postgres, Redis and five services |
| Plans and limits                 | [Free, Pro, Growth](/pricing)                                                    | The provider's                  | None, every feature is unlocked   |

The `limits` setting for sandboxes works the same way with every kind of account. See [Limits and exclusions](/docs/sandboxes/setup#limits-and-exclusions).

## What Cloud runs for you

- **The server.** The API, database, proxy, webhook listener and the worker that pauses idle workspaces, kept up to date.
- **Provider accounts.** Leave out `apiKey` and Gitterm creates the sandbox or workspace in its own account. You don't sign up with each provider, and switching provider is one setting.
- **Cleanup.** Every sandbox stops at its lifetime, even on providers that never stop machines themselves, such as exe.dev and Railway. Idle sandboxes and workspaces pause, and paused time isn't billed as running compute. See [Cleanup](/docs/sandboxes/security#cleanup).
- **Previews.** When Gitterm serves the preview, sign in to open it in your browser without copying an access header. See [Previews through Gitterm](/docs/sandboxes/jobs-and-previews#previews-through-gitterm).
- **One place to see everything.** Workspaces, sandboxes and snapshots are listed in the dashboard.
- **Billing.** One plan and one spend limit across every provider. Model usage stays with your model provider, with no markup. See [Plans and billing](/docs/cloud/plans-and-billing).

## Start

1. Sign in at [gitterm.dev](/dashboard) with GitHub. The Free plan needs no card.
2. Pick what you want to do:
   - Give your local agent sandboxes: run `npx @gitterm/cli@latest setup` and sign in when it asks. See [Sandbox setup](/docs/sandboxes/setup).
   - Move a local OpenCode or Pi session to the cloud: follow [Move a session](/docs/workspaces/move-a-session).
   - Start an agent in the browser: follow [Quickstart, path 2](/docs/quickstart#path-2-start-a-cloud-workspace).

## When to use something else

- **Your provider key** suits sandboxes only, when you already have a provider account, or need a provider or setting Cloud doesn't offer. See [Direct accounts](/docs/sandboxes/setup#direct-accounts).
- **Self-hosting** suits teams that must keep everything on their own infrastructure, or want no plan limits and are happy to run the services. See [Self-hosting](/docs/self-hosting/overview).

You can switch later. A sandbox account is a few lines of settings, and the CLI, SDK and plugins take a `serverUrl` for a self-hosted server.

## Related

- [Plans and billing](/docs/cloud/plans-and-billing)
- [Managed and direct accounts](/docs/concepts#managed-and-direct-accounts)
- [Self-hosting](/docs/self-hosting/overview)
