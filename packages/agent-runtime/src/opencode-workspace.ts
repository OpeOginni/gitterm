/**
 * Keeps a cloud workspace's title in step with what its OpenCode agent works on:
 * session titles become the workspace name through `workspaceOps.setTitle`, and the
 * number of top-level sessions reaches the dashboard through `workspaceOps.reportSessions`.
 */
export const OPENCODE_WORKSPACE_PLUGIN_PATH = "~/.config/opencode/plugins/gitterm-workspace.js";

// Plain ESM loaded in-process by OpenCode, so it imports nothing. OpenCode 2.x
// emits `session.renamed` ({ sessionID, title }) when it titles a session, and
// `session.created` (with the title it was created with, if any).
// T3 Code installs it too, but without `reportSessions`: OpenCode there sees only its own threads.
export const opencodeWorkspacePlugin = ({
  reportSessions,
}: {
  reportSessions: boolean;
}) => String.raw`
const REPORT_SESSIONS = ${reportSessions};
const RESUBSCRIBE_MS = 5000;
const COUNT_DELAY_MS = 2000;
const TITLE_EVENTS = ["session.created", "session.renamed"];
// A fork creates a session without a session.created event.
const COUNT_EVENTS = ["session.created", "session.forked", "session.deleted", "session.archived", "session.unarchived"];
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
        await call("setTitle", { activity: next }).then(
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

    // Counts once a burst of session events settles, one count at a time, and sends a changed count.
    let sentCount;
    let countTimer;
    let counting = false;
    let recount = false;
    const countNow = async () => {
      if (counting) return void (recount = true);
      counting = true;
      do {
        recount = false;
        try {
          const count = await countSessions(ctx);
          if (count !== sentCount) {
            await call("reportSessions", { count });
            sentCount = count;
          }
        } catch (error) {
          // The report may still have landed, so don't assume the stored count.
          sentCount = undefined;
          warn("could not report the session count", error);
        }
      } while (recount && !controller.signal.aborted);
      counting = false;
    };
    const reportCount = () => {
      clearTimeout(countTimer);
      countTimer = setTimeout(countNow, COUNT_DELAY_MS);
    };

    const types = REPORT_SESSIONS ? [...new Set([...TITLE_EVENTS, ...COUNT_EVENTS])] : TITLE_EVENTS;
    void (async () => {
      while (!controller.signal.aborted) {
        // Counts at startup, and again after a reconnect in case events were missed.
        if (REPORT_SESSIONS) reportCount();
        try {
          for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
            if (REPORT_SESSIONS && COUNT_EVENTS.includes(event.type)) reportCount();
            // Awaited, so titles are queued in the order OpenCode set them.
            if (TITLE_EVENTS.includes(event.type)) await onTitled(event.data);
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
