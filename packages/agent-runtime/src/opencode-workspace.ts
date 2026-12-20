/**
 * Keeps a cloud workspace's title in step with what its OpenCode agent works on:
 * session titles become the workspace name through `workspaceOps.setTitle`.
 */
export const OPENCODE_WORKSPACE_PLUGIN_PATH = "~/.config/opencode/plugins/gitterm-workspace.js";

// Plain ESM loaded in-process by OpenCode, so it imports nothing. OpenCode 2.x
// emits `session.renamed` ({ sessionID, title }) when it titles a session, and
// `session.created` (with the title it was created with, if any).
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
    const controller = new AbortController();
    // One request at a time, so an older title never lands last; the newest waits its turn.
    let sent;
    let pending;
    let sending = false;
    const send = async (title) => {
      pending = title;
      if (sending) return;
      sending = true;
      // Stops once the plugin is unloaded, so a reloaded copy's newer titles win.
      while (pending !== undefined && !controller.signal.aborted) {
        const next = pending;
        pending = undefined;
        if (next === sent) continue;
        await setTitle(next).then(
          () => (sent = next),
          (error) => {
            // The request may still have landed, so don't assume the stored title.
            sent = undefined;
            warn("could not update the workspace title", error);
          },
        );
      }
      sending = false;
    };
    const onTitled = async (data) => {
      const title = typeof data?.title === "string" ? data.title.trim() : "";
      if (!title || PLACEHOLDER.test(title) || typeof data.sessionID !== "string") return;
      // Subagent sessions describe a slice of the work, not the workspace.
      const session = await ctx.session.get({ sessionID: data.sessionID }).catch(() => undefined);
      if (session && !session.parentID) void send(title);
    };

    // OpenCode may load this after the first session was created and titled.
    void Promise.resolve()
      .then(() => ctx.session.list({ parentID: null, archived: false, order: "desc", limit: 1 }))
      .then((page) => page.data[0] && onTitled({ sessionID: page.data[0].id, title: page.data[0].title }))
      .catch((error) => warn("could not read the latest session", error));
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const types = ["session.created", "session.renamed"];
          // Awaited, so titles are queued in the order OpenCode set them.
          for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
            if (types.includes(event.type)) await onTitled(event.data);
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
