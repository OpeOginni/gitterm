/**
 * Keeps a cloud workspace's title in step with what its OpenCode agent works on:
 * session titles become `<repo>: <activity>` through `workspaceOps.setTitle`.
 */
export const OPENCODE_WORKSPACE_PLUGIN_PATH = "~/.config/opencode/plugins/gitterm-workspace.js";

/** Source of the plugin OpenCode loads from its config plugins directory. */
export function renderOpencodeWorkspacePlugin(): string {
  return OPENCODE_WORKSPACE_PLUGIN;
}

// Plain ESM loaded in-process by OpenCode, so it imports nothing. OpenCode 2.x
// emits `session.renamed` ({ sessionID, title }) when it titles a session.
const OPENCODE_WORKSPACE_PLUGIN = String.raw`
const DEBOUNCE_MS = 1500;
const RESUBSCRIBE_MS = 5000;
// OpenCode shows these when a session has no title yet.
const PLACEHOLDER = /^(new|child) session\b/i;
const warn = (message, error) =>
  console.warn("[gitterm-workspace] " + message + ": " + String(error?.message ?? error));

async function setTitle(activity) {
  const base = process.env.WORKSPACE_API_URL.replace(/\/+$/, "");
  const trpcBase = base.endsWith("/trpc") ? base : base + "/trpc";
  const url = trpcBase + "/workspaceOps.setTitle";
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.WORKSPACE_AUTH_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ activity }),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => undefined);
  const data = body?.result?.data?.json ?? body?.result?.data;
  if (!response.ok || typeof data?.name !== "string") {
    throw new Error(body?.error?.json?.message ?? body?.error?.message ?? "status " + response.status);
  }
  return data;
}

export default {
  id: "gitterm-workspace",
  async setup(ctx) {
    if (!process.env.WORKSPACE_API_URL || !process.env.WORKSPACE_AUTH_TOKEN) return;
    let lastSent;
    let timer;
    let explicitlyNamed = false;
    // The automatic title request in flight, so an explicit rename lands after it.
    let sending = Promise.resolve();
    const send = (title) => {
      // An explicit workspace_rename wins over session titles still in flight.
      if (explicitlyNamed || title === lastSent) return;
      lastSent = title;
      sending = setTitle(title).then(
        () => {},
        (error) => {
          lastSent = undefined;
          warn("could not update the workspace title", error);
        },
      );
    };
    const onRenamed = async (data) => {
      if (explicitlyNamed) return;
      const title = typeof data?.title === "string" ? data.title.trim() : "";
      if (!title || PLACEHOLDER.test(title) || typeof data.sessionID !== "string") return;
      // Subagent sessions describe a slice of the work, not the workspace.
      const session = await ctx.session.get({ sessionID: data.sessionID }).catch(() => undefined);
      if (!session || session.parentID || explicitlyNamed) return;
      clearTimeout(timer);
      timer = setTimeout(() => send(title), DEBOUNCE_MS);
    };

    if (typeof ctx.tool?.transform === "function") {
      await ctx.tool.transform((editor) => {
        editor.add({
          name: "workspace_rename",
          description:
            "Rename this GitTerm workspace to '<repo>: <activity>' when your task becomes clear or shifts. Keep the activity under 40 characters, e.g. 'Fix login redirect'. Use this instead of the gitterm workspace rename command, so session titles stop overriding your choice.",
          input: {
            type: "object",
            properties: { activity: { type: "string", description: "What you are working on, without the repo name" } },
            required: ["activity"],
            additionalProperties: false,
          },
          async execute(input) {
            const activity = typeof input?.activity === "string" ? input.activity.trim() : "";
            if (!activity) throw new Error("activity is required");
            clearTimeout(timer);
            // Set before awaiting, so session titles arriving meanwhile are dropped.
            const named = explicitlyNamed;
            explicitlyNamed = true;
            const result = await sending
              .then(() => setTitle(activity))
              .catch((error) => {
                explicitlyNamed = named;
                throw error;
              });
            if (result.applied) lastSent = activity;
            else explicitlyNamed = named;
            return {
              content: result.applied
                ? "Workspace renamed to " + result.name
                : "The user named this workspace '" + result.name + "', so it keeps that name.",
            };
          },
        });
      });
    }

    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types: ["session.renamed"], signal: controller.signal })) {
            if (event.type === "session.renamed") void onRenamed(event.data);
          }
        } catch (error) {
          if (!controller.signal.aborted) warn("session events stopped", error);
        }
        if (!controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, RESUBSCRIBE_MS));
      }
    })();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  },
};
`;
