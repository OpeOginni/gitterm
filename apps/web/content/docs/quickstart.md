---
title: Quickstart
description: Run your first command in a remote sandbox, or start a cloud workspace.
---

This page has two short paths. Path 1 gives your local agent a remote sandbox, shown here with OpenCode. Path 2 runs an agent in a cloud workspace. They are independent; pick the one you need. For how they differ, see [Concepts](/docs/concepts).

## Path 1: run a command in a sandbox

Your agent and your files stay local. The agent runs one command in a remote sandbox and reads the result.

### Before you start

- OpenCode installed, and a Git checkout to work in.
- Node.js 22.12 or newer.

### Steps

1. Set up your agents:

   ```sh
   npx @gitterm/cli@latest setup
   ```

   It asks which agents to set up, then offers to sign you in. Signed in, sandboxes run on your Gitterm account and use its credit. To pay your own provider instead, say yes when it asks about your own provider account, or run `gitterm sandbox setup` later.

2. Restart OpenCode in your checkout and ask the agent:

   ```text
   Create a sandbox, sync this checkout to it, and run npm test there.
   ```

   OpenCode asks you to approve creating the sandbox, uploading the checkout, and running the command. The upload prompt lists the files that will be uploaded. The sandbox appears under **Sandboxes** in OpenCode's right sidebar.

   You should see a job result such as `Job job_… in sandbox …: succeeded, exit 0`, followed by the test output.

3. Ask the agent to destroy the sandbox.

   You should see `Sandbox <id> is terminated (confirmed with the provider).`

Pi, Codex and Claude Code work the same way: `setup` covers them too. To write the settings by hand, see [Setup](/docs/sandboxes/setup).

> [!WARNING]
> A sandbox uses credit, or bills your provider, while it exists. It is deleted at the end of its lifetime, but destroying it yourself stops charges sooner.

Next: [Sandbox tools](/docs/sandboxes/tools) and [Jobs and previews](/docs/sandboxes/jobs-and-previews).

## Path 2: start a cloud workspace

A cloud workspace runs the agent itself in the cloud.

### Before you start

- A Gitterm account. Sign in with GitHub.
- A model credential, added under **Models** in the dashboard, so the agent can call a model as soon as it starts.
- For a private repository, GitHub connected under **Integrations**. See [Connections](/docs/integrations/connections#github). Public repositories need nothing.

### Steps

1. Sign in to the dashboard and click **New workspace**.
2. Pick a GitHub repository. **Options** holds the rest: the branch, agent, machine and integrations.
3. Click **Start workspace**.

   You should see the new workspace in your dashboard. When it is running, open it in the browser or connect a local client; see [Connect](/docs/workspaces/connect).

> [!WARNING]
> A cloud workspace can be charged while it runs. Pause or terminate it in Gitterm when you are finished.

### Or move a local OpenCode session

To continue a session you already started, run `npx @gitterm/cli@latest setup` and then `/cloud` in OpenCode or Pi. It moves the conversation and checkout into a cloud workspace, and `/cloud-return` brings them back when you're done. See [Move a session](/docs/workspaces/move-a-session) for the steps.
