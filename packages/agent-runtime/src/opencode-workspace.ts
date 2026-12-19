/**
 * Keeps a cloud workspace's title in step with what its OpenCode agent works on:
 * session titles become `<repo>: <activity>` through `workspaceOps.setTitle`.
 */
export const OPENCODE_WORKSPACE_PLUGIN_PATH = "~/.config/opencode/plugins/gitterm-workspace.js";

// Plain ESM loaded in-process by OpenCode, so it imports nothing. OpenCode 2.x
// emits `session.renamed` ({ sessionID, title }) when it titles a session.
export const OPENCODE_WORKSPACE_PLUGIN = String.raw`
const RESUBSCRIBE_MS = 5000;
// OpenCode shows these when a session has no title yet.
const PLACEHOLDER = /^(new|child) session\b/i;
const warn = (message, error) =>
  console.warn("[gitterm-workspace] " + message + ": " + String(error?.message ?? error));

async function setTitle(activity) {
  const response = await fetch(process.env.WORKSPACE_API_URL.replace(/\/$/, "") + "/workspaceOps.setTitle", {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.WORKSPACE_AUTH_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ activity }),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new Error(body?.error?.json?.message ?? body?.error?.message ?? "status " + response.status);
  }
}

export default {
  id: "gitterm-workspace",
  async setup(ctx) {
    if (!process.env.WORKSPACE_API_URL || !process.env.WORKSPACE_AUTH_TOKEN) return;
    let lastSent;
    const onRenamed = async (data) => {
      const title = typeof data?.title === "string" ? data.title.trim() : "";
      if (!title || PLACEHOLDER.test(title) || typeof data.sessionID !== "string") return;
      // Subagent sessions describe a slice of the work, not the workspace.
      const session = await ctx.session.get({ sessionID: data.sessionID }).catch(() => undefined);
      if (!session || session.parentID || title === lastSent) return;
      lastSent = title;
      await setTitle(title).catch((error) => {
        lastSent = undefined;
        warn("could not update the workspace title", error);
      });
    };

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
    return () => controller.abort();
  },
};
`;
