/**
 * Keeps a cloud workspace's title in step with what its OpenCode agent works on:
 * session titles become the workspace name through `workspaceOps.setTitle`, and the
 * number of top-level sessions reaches the dashboard through `workspaceOps.reportSessions`.
 */
export const OPENCODE_WORKSPACE_PLUGIN_PATH = "~/.config/opencode/plugins/gitterm-workspace.js";

// Plain ESM loaded in-process by OpenCode, so it imports nothing. OpenCode 2.x
// emits `session.renamed` ({ sessionID, title }) when it titles a session.
// T3 Code installs it too, but without `reportSessions`: OpenCode there sees only its own threads.
export const opencodeWorkspacePlugin = ({
  reportSessions,
}: {
  reportSessions: boolean;
}) => String.raw`
const REPORT_SESSIONS = ${reportSessions};
const RESUBSCRIBE_MS = 5000;
const COUNT_DELAY_MS = 2000;
const COUNT_EVENTS = ["session.created", "session.deleted", "session.archived", "session.unarchived"];
// OpenCode shows these when a session has no title yet.
const PLACEHOLDER = /^(new|child) session\b/i;
const warn = (message, error) =>
  console.warn("[gitterm-workspace] " + message + ": " + String(error?.message ?? error));

async function call(procedure, input) {
  const response = await fetch(process.env.WORKSPACE_API_URL.replace(/\/$/, "") + "/workspaceOps." + procedure, {
    method: "POST",
    headers: { Authorization: "Bearer " + process.env.WORKSPACE_AUTH_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(input),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new Error(body?.error?.json?.message ?? body?.error?.message ?? "status " + response.status);
  }
}

// Top-level sessions that are not archived; subagent sessions are part of their parent's work.
async function countSessions(ctx) {
  let count = 0;
  let page = await ctx.session.list({ parentID: null, archived: false, limit: 200 });
  for (;;) {
    count += page.data.length;
    if (!page.data.length || !page.cursor?.next) return count;
    page = await ctx.session.list({ cursor: page.cursor.next, limit: 200 });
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
      await call("setTitle", { activity: title }).catch((error) => {
        lastSent = undefined;
        warn("could not update the workspace title", error);
      });
    };

    let sentCount;
    let countTimer;
    // Waits for a burst of session events to settle, then sends the count if it changed.
    const reportCount = () => {
      clearTimeout(countTimer);
      countTimer = setTimeout(async () => {
        try {
          const count = await countSessions(ctx);
          if (count === sentCount) return;
          await call("reportSessions", { count });
          sentCount = count;
        } catch (error) {
          warn("could not report the session count", error);
        }
      }, COUNT_DELAY_MS);
    };

    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        // Counts at startup, and again after a reconnect in case events were missed.
        if (REPORT_SESSIONS) reportCount();
        try {
          const types = REPORT_SESSIONS ? ["session.renamed", ...COUNT_EVENTS] : ["session.renamed"];
          for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
            if (event.type === "session.renamed") void onRenamed(event.data);
            else reportCount();
          }
        } catch (error) {
          if (!controller.signal.aborted) warn("session events stopped", error);
        }
        if (!controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, RESUBSCRIBE_MS));
      }
    })();
    return () => {
      controller.abort();
      clearTimeout(countTimer);
    };
  },
};
`;
