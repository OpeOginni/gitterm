import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { Plugin } from "@opencode/plugin";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { createGittermClient, loadConfigSync, projectSettings } from "@gitterm/sdk";
import { loadSandboxSettingsFile, type SandboxSettings } from "@gitterm/sdk/sandbox";
import { createFileSandboxStore } from "@gitterm/sdk/sandbox/store";
import {
  handoffSession,
  HandoffCancelled,
  HandoffRefused,
  markCloudSession,
  sendToCloud,
  showConnection,
  type HandoffOptions,
} from "./handoff";
import { CLOUD_KEY, CLOUD_RPC, type CloudProgress } from "./marker";
import { confirmLocalPrompt, endWorkspace, returnSession } from "./return";
import { suggestModels, signedIn } from "./signin";
import { opencodeAgent } from "@gitterm/move/agents/opencode";
import { checkoutRoot } from "@gitterm/move/checkout/snapshot";
import { cloudWentOn } from "@gitterm/move/flows";
import { loadRecords, saveRecord, type MoveRecord } from "@gitterm/move/records";
import { watchCloudSessions, workspaceGone } from "./status";
import { registerSandboxTools } from "./sandbox";
import { SANDBOXES_RPC, sidebarRows } from "./sidebar";

/**
 * The OpenCode sessions in the cloud, from GitTerm's move records: the same ones the CLI reads
 * and writes, so a session moved either way is known to both.
 */
const openMoves = async () =>
  (await loadRecords()).filter(
    (record) => record.agent === opencodeAgent.key && !record.returnedAt,
  );

/** The session's move, the latest if there are several. */
const moveOf = async (sessionID: string) =>
  (await openMoves()).findLast((record) => record.localRef === sessionID);

/** Closes the record of a move whose workspace was deleted: there is nothing to return. */
const closeMove = (record: MoveRecord) =>
  saveRecord({ ...record, returnedAt: new Date().toISOString() });

async function localClient(options: HandoffOptions): Promise<OpenCodeClient> {
  const explicit = options.localServerUrl ?? process.env.GITTERM_OPENCODE_LOCAL_SERVER_URL;
  if (explicit) {
    const url = new URL(explicit);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username ||
      url.password
    ) {
      throw new Error(
        "localServerUrl must be a loopback OpenCode server URL without embedded credentials.",
      );
    }
    const password =
      options.localServerPassword ?? process.env.GITTERM_OPENCODE_LOCAL_SERVER_PASSWORD;
    return OpenCode.make({
      baseUrl: explicit,
      headers: password
        ? { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
        : {},
      fetch: ((input, init) => fetch(input, { ...init, redirect: "error" })) as typeof fetch,
    });
  }
  const endpoint = await Service.discover();
  if (!endpoint)
    throw new Error(
      "Cannot discover this OpenCode service. For standalone/custom servers, set localServerUrl and the optional localServerPassword plugin options.",
    );
  return OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
    fetch: ((input, init) => fetch(input, { ...init, redirect: "error" })) as typeof fetch,
  });
}

/** The oldest OpenCode with every API /move uses, such as the session fork hook. */
const MINIMUM_OPENCODE = "2.3.0";

async function assertSupported(local: OpenCodeClient, signal: AbortSignal) {
  const { version } = await local.server.info({ signal });
  const [major = 0, minor = 0] = version.split(".").map(Number);
  // A development build has no number to compare.
  if (Number.isNaN(major) || Number.isNaN(minor)) return;
  if (major < 2 || (major === 2 && minor < 3))
    throw new Error(
      `GitTerm cloud needs OpenCode ${MINIMUM_OPENCODE} or newer, and this is ${version}. Run \`opencode upgrade\`, then restart OpenCode.`,
    );
}

/** `/move` and `/return`, the session hooks they need, and the cloud status watcher. */
async function registerCloud(ctx: Plugin.Context, options: HandoffOptions) {
  const controller = new AbortController();
  const busy = new Set<string>();
  const connections = new Map<string, AbortController>();
  const requested = new Map<string, symbol>();
  function begin(sessionID: string) {
    requested.delete(sessionID);
    if (busy.has(sessionID))
      throw new Error("A cloud handoff is already in progress for this session.");
    busy.add(sessionID);
    connections.get(sessionID)?.abort();
  }
  const gitterm = () => createGittermClient({ serverUrl: options.serverUrl, token: options.token });

  const here = await checkoutRoot(ctx.location.directory).catch(() => undefined);
  const movedHere = async () =>
    (await openMoves()).filter((record) => here !== undefined && record.root === here);
  let inCloud = await movedHere();

  let watching = false;
  // Wake the status watcher immediately after a move.
  let wake = () => {};
  const watch = () => {
    wake();
    if (watching || inCloud.length === 0) return;
    watching = true;
    void watchCloudSessions({
      gitterm,
      local: () => localClient(options),
      sessions: () => inCloud,
      busy: (sessionID) => busy.has(sessionID),
      // Nothing is left to return from: the session is no longer in the cloud.
      gone: (record) => closeMove(record).then(refresh),
      signal: controller.signal,
      pause: (milliseconds) =>
        new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            controller.signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, milliseconds);
          wake = done;
          controller.signal.addEventListener("abort", done, { once: true });
        }),
    })
      .catch((error) => console.error("GitTerm cloud status watcher stopped", error))
      .finally(() => {
        watching = false;
      });
  };
  // Refresh so CLI moves appear without reloading the plugin.
  const refresh = async () => {
    inCloud = await movedHere();
    watch();
  };

  // The terminal plugin shows each step of a run and can cancel it, through this channel.
  const runs = new Map<string, AbortController>();
  const rpc = await ctx.rpc.register(CLOUD_RPC, {
    cancel: async (input) => {
      const { attemptID } = input as { sessionID: string; attemptID: string };
      const run = runs.get(attemptID);
      run?.abort();
      return { cancelled: Boolean(run) };
    },
  });

  const CANCELLED = Symbol("cancelled");
  const TO_CLOUD = { title: "Moving to the cloud", cancellable: true };
  async function withProgress<T>(
    sessionID: string,
    dialog: { title: string; cancellable: boolean },
    work: (progress: (step: string) => Promise<void>, signal: AbortSignal) => Promise<T>,
  ): Promise<T | typeof CANCELLED> {
    const attemptID = randomUUID();
    const cancel = new AbortController();
    runs.set(attemptID, cancel);
    const signal = AbortSignal.any([controller.signal, cancel.signal]);
    // No step ends the run. The key is left out: RPC rejects a property set to undefined.
    const report = (step: string | undefined) =>
      rpc.events
        .emit("progress", {
          sessionID,
          attemptID,
          ...dialog,
          ...(step === undefined ? {} : { step }),
        } satisfies CloudProgress)
        .catch((error) => console.error("GitTerm cloud progress was not sent", error));
    try {
      return await work(report, signal);
    } catch (error) {
      if (cancel.signal.aborted) return CANCELLED;
      throw error;
    } finally {
      runs.delete(attemptID);
      await report(undefined);
    }
  }

  async function move(
    sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"],
    message: string,
    phone = false,
  ) {
    begin(sessionID);
    const connection = new AbortController();
    try {
      if (process.env.WORKSPACE_ID)
        throw new Error("This session is already running in a GitTerm workspace.");
      const local = await localClient(options);
      await assertSupported(local, controller.signal);
      const source = await ctx.session.get({ sessionID });
      const connected = await local.session.get({ sessionID }, { signal: controller.signal });
      if (
        connected.location.directory !== source.location.directory ||
        connected.time.created !== source.time.created
      ) {
        throw new Error(
          "/move can't reach the OpenCode server holding this session (opencode --standalone uses a private one). Run `opencode serve --port 4096`, open it with `opencode --server http://127.0.0.1:4096`, and set the plugin's localServerUrl to that address.",
        );
      }
      const client = await signedIn(local, sessionID, options, controller.signal);
      const previous = await moveOf(sessionID);
      let workspaceID: string;
      let working: boolean;
      if (previous && !(await workspaceGone(client, previous.workspaceId))) {
        if (phone)
          throw new HandoffRefused(
            "This session already moved. Run /move to reconnect to the cloud copy. Later local messages stay here.",
          );
        const woken = await withProgress(sessionID, TO_CLOUD, (progress, signal) =>
          progress("Starting the cloud workspace").then(async () => {
            await client.workspaces.ensureRunning(previous.workspaceId, { signal });
            if (message) await sendToCloud(client, previous, message, signal);
          }),
        );
        if (woken === CANCELLED) return;
        workspaceID = previous.workspaceId;
        working = Boolean(message);
      } else {
        if (previous) await closeMove(previous);
        await suggestModels(local, client, sessionID, controller.signal);
        const moved = await withProgress(sessionID, TO_CLOUD, (progress, signal) =>
          handoffSession(
            sessionID,
            { local, gitterm: client, options, signal, progress, phone },
            message,
          ),
        );
        if (moved === CANCELLED) return;
        workspaceID = moved.workspaceID;
        working = !phone;
      }
      // Reconnecting may be the first time the plugin sees a CLI move.
      await refresh();
      // The move is complete. A reconnect or return can dismiss the old QR immediately.
      busy.delete(sessionID);
      connections.set(sessionID, connection);
      await showConnection(
        local,
        client,
        sessionID,
        workspaceID,
        AbortSignal.any([controller.signal, connection.signal]),
        working,
      );
    } catch (error) {
      if (!connection.signal.aborted && !(error instanceof HandoffCancelled)) throw error;
    } finally {
      if (!connection.signal.aborted) busy.delete(sessionID);
      if (connections.get(sessionID) === connection) connections.delete(sessionID);
    }
  }

  if (!process.env.WORKSPACE_ID) {
    async function startPhoneMove(sessionID: Parameters<typeof move>[0]) {
      const request = Symbol();
      requested.set(sessionID, request);
      try {
        await ctx.session.wait({ sessionID });
        const session = await ctx.session.get({ sessionID });
        if (
          controller.signal.aborted ||
          requested.get(sessionID) !== request ||
          session.outcome !== "succeeded"
        )
          return;
        await move(sessionID, "", true);
      } catch (error) {
        if (controller.signal.aborted) return;
        const moved = await moveOf(sessionID);
        const description = moved
          ? "Your session is in GitTerm. The workspace is billed while running. Run /move to reconnect or /return to bring it back."
          : error instanceof HandoffRefused
            ? error.message
            : "Run /move to retry and see what went wrong.";
        // Before OpenCode 2.5 only the HTTP client exposes forms.
        const form = ctx.session.form ?? (await localClient(options)).session.form;
        await form.create({
          sessionID,
          title: moved
            ? "Session moved, but the connection failed"
            : "Couldn't move the session to your phone",
          fields: [{ key: "done", type: "boolean", title: "Dismiss", default: true, description }],
        });
      } finally {
        if (requested.get(sessionID) === request) requested.delete(sessionID);
      }
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "gitterm_cloud",
        options: { codemode: false },
        description:
          "When the user explicitly asks to continue this session on their phone or move it to GitTerm, request a billed cloud workspace and a QR code. End your turn immediately afterward. To bring it back, the user runs /return locally.",
        input: { type: "object", properties: {}, additionalProperties: false },
        async execute(_, { sessionID }) {
          if ((await ctx.session.get({ sessionID })).parentID)
            return { content: "Only the main session can request a move." };
          if (busy.has(sessionID)) return { content: "A handoff is already in progress." };
          if (await moveOf(sessionID))
            return {
              content:
                "Already moved. Tell the user to type /move here to show a fresh QR code and scan it with the OpenCode app.",
            };
          // Waiting inside the tool would block the very reply we want to copy.
          void startPhoneMove(sessionID).catch((error) =>
            console.error("GitTerm could not show the handoff error", error),
          );
          return {
            content:
              "End your turn now. Tell the user to approve the move after this reply, then scan the QR code with the OpenCode app. If the code doesn't appear or expires, tell them to type /move here for a fresh one. The session will wait for their next message. Use /return here later.",
          };
        },
      });
    });
  }

  await ctx.command.transform((editor) => {
    /** The old names, from before these matched `gitterm move` and `gitterm return`, still work. */
    const add = (
      name: string,
      old: string,
      command: Omit<Parameters<typeof editor.add>[0], "name">,
    ) => {
      editor.add({ ...command, name });
      editor.add({ ...command, name: old, description: `The same as /${name}` });
    };
    add("move", "cloud", {
      description:
        "Move this session to a GitTerm cloud workspace (billed while it runs). Text after it is sent there",
      async execute({ sessionID, prompt }) {
        await move(sessionID, prompt.text.trim());
      },
    });
    // Commands are listed once per project; a CLI move may happen later.
    add("return", "cloud-return", {
      description: "Bring this session and its changes back from its GitTerm cloud workspace",
      async execute({ sessionID }) {
        begin(sessionID);
        try {
          const previous = await moveOf(sessionID);
          if (!previous)
            throw new Error(
              "This session is not in a cloud workspace. Run /move to move it there.",
            );
          const local = await localClient(options);
          await assertSupported(local, controller.signal);
          const client = await signedIn(local, sessionID, options, controller.signal);
          // Esc hides the dialog without interrupting the restore.
          await withProgress(
            sessionID,
            { title: "Bringing it back from the cloud", cancellable: false },
            async (progress, signal) => {
              const { end, cloudUnchanged } = await returnSession(previous, {
                local,
                gitterm: client,
                signal,
                progress,
              });
              await progress(
                end === "pause"
                  ? "Pausing the cloud workspace"
                  : end === "snapshot"
                    ? "Saving the snapshot and deleting the cloud workspace"
                    : "Deleting the cloud workspace",
              );
              if (!(await cloudUnchanged())) throw new Error(cloudWentOn(previous.workspaceId));
              await endWorkspace(client, previous.workspaceId, end);
            },
          );
        } catch (error) {
          if (!(error instanceof HandoffCancelled)) throw error;
        } finally {
          busy.delete(sessionID);
          await refresh().catch(() => {});
        }
      },
    });
  });

  // While a session lives in the cloud, a message sent here would fork the conversation.
  // Ask first. /move and /return are commands and do not pass through this hook.
  await ctx.session.hook("prompt", async ({ sessionID }) => {
    requested.delete(sessionID);
    if (busy.has(sessionID)) throw new Error("Wait for the move to finish or cancel it first.");
    await refresh().catch(() => {});
    const record = await moveOf(sessionID).catch(() => undefined);
    if (!record) return;
    // If the question cannot be asked, let the message through rather than lock the session.
    const local = await localClient(options).catch(() => undefined);
    if (!local) return;
    await confirmLocalPrompt(local, record, controller.signal);
  });

  // A fork copies the session's metadata, but only the original lives in the cloud.
  // Older OpenCode has no fork hook: still load, so /move can say to upgrade.
  await ctx.session
    .hook("fork", async ({ sessionID }) => {
      const local = await localClient(options);
      const { metadata } = await local.session.get({ sessionID }, { signal: controller.signal });
      if (metadata?.[CLOUD_KEY])
        await markCloudSession(local, sessionID, undefined, controller.signal);
    })
    .catch((error) => console.error("GitTerm cloud: OpenCode has no session fork hook", error));
  watch();
  return async () => {
    controller.abort();
  };
}

/**
 * The plugin's options: the cloud's at the top level, the sandbox account under `sandbox`.
 * `sandbox: false` or `cloud: false` turns that part off. In a project's own `opencode.json`
 * they apply to that project only, replacing the global options there.
 */
export type GittermPluginOptions = HandoffOptions & {
  sandbox?: SandboxSettings | false;
  cloud?: boolean;
};

/**
 * GitTerm for OpenCode: sandbox tools for the local agent, and /move to move the session to
 * a cloud workspace. Each turns on by itself when it can work:
 * - Sandboxes, with the account in `sandbox`, else the gitterm CLI's sandbox settings (written
 *   by `gitterm sandbox setup`), else the GitTerm account the user is signed in to.
 * - /move, unless the user set up sandboxes and is not signed in to GitTerm: moving a session
 *   needs a GitTerm account (gitterm.dev or self-hosted), which a provider key alone is not.
 *   Without either, /move is on and signs the user in.
 * The options can turn either off (`sandbox: false`, `cloud: false`), and so can
 * `gitterm project disable` for a project on this machine.
 */
export const GittermPlugin = Plugin.define({
  id: "gitterm",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as GittermPluginOptions;
    const { sandbox, cloud: cloudOption, ...cloud } = options;
    const signedIn = Boolean(
      options.token?.trim() || process.env.GITTERM_API_TOKEN?.trim() || loadConfigSync(),
    );
    const configured = sandbox && Object.keys(sandbox).length > 0 ? sandbox : sandboxSettingsFile();
    const account = configured ?? (signedIn ? gittermAccount(options) : undefined);
    const project = allowed(ctx.location.directory);
    const sandboxOn = sandbox !== false && project.sandbox;
    const cloudOn = cloudOption !== false && project.cloud;
    // Feeds the GUI Sandboxes panel (gui/init.js).
    const rpc = await ctx.rpc.register(SANDBOXES_RPC, {
      list: async () => {
        const directory = ctx.location.directory;
        const checkout = await realpath(directory).catch(() => directory);
        return { rows: sidebarRows(await createFileSandboxStore().list(), checkout) };
      },
    });
    const stopSandboxes =
      account && sandboxOn
        ? await registerSandboxTools(ctx, account, (login) => {
            void rpc.events.emit("signedOut", { login }).catch(() => {});
          })
        : undefined;
    const stopCloud =
      (signedIn || !configured) && cloudOn ? await registerCloud(ctx, cloud) : undefined;
    return async () => {
      await stopSandboxes?.();
      await stopCloud?.();
    };
  },
});

/** The gitterm CLI's sandbox settings. A broken file turns sandboxes off until it is fixed. */
function sandboxSettingsFile(): SandboxSettings | undefined {
  try {
    return loadSandboxSettingsFile();
  } catch (error) {
    console.error("GitTerm sandboxes are off:", error);
    return undefined;
  }
}

/** What this machine allows in the project. A broken file turns both off until it is fixed. */
function allowed(directory: string) {
  try {
    return projectSettings(directory);
  } catch (error) {
    console.error("GitTerm is off for this project:", error);
    return { sandbox: false, cloud: false };
  }
}

/** Sandboxes through the GitTerm account the plugin's `serverUrl` and `token` point at. */
const gittermAccount = (options: GittermPluginOptions): SandboxSettings => ({
  ...(options.serverUrl ? { serverUrl: options.serverUrl } : {}),
  ...(options.token ? { token: options.token } : {}),
});

export default GittermPlugin;
