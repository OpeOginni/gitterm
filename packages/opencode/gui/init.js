// This checkout's live sandboxes, in a session panel of OpenCode Desktop and the web app: the rows
// the terminal sidebar shows (src/sidebar.ts), read through the server plugin. It never calls a
// provider.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const REFRESH_MS = 3000;
const DOT = { running: "status-success", deleting: "status-danger" };

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Links = ctx.GetService("Links");
  const Layout = ctx.GetService("Layout");
  const changed = ctx.CreateSignal();
  let directory = "";
  let rows = [];

  const refresh = async () => {
    const shown = directory;
    if (!shown) return;
    const res = await Server.RpcAsync("gitterm.sandboxes", "list", {}, { directory: shown });
    const next = (res.ok && res.json && res.json.output && res.json.output.rows) || [];
    if (shown !== directory || JSON.stringify(next) === JSON.stringify(rows)) return;
    rows = next;
    changed.Fire();
  };
  // Only while the panel is on screen.
  setInterval(() => {
    if (Layout.PanelState("sandboxes") === "visible") task.spawn(refresh);
  }, REFRESH_MS);

  ctx.AddPanel({
    id: "sandboxes",
    title: "Sandboxes",
    description: "This checkout's GitTerm sandboxes",
    icon: "server",
    render: (view, props) => {
      if (props.directory !== directory) {
        directory = props.directory;
        rows = [];
        task.spawn(refresh);
      }
      return view.Memo("sandboxes", `${directory}:${changed.Version()}`, () =>
        ui.col(
          { w: "full", h: "full", fill: "bg-base", pad: 16, gap: 12 },
          rows.length === 0
            ? [ui.text("No live sandboxes for this checkout.", { size: 13, color: "text-weak" })]
            : rows.map((row) =>
                ui.col({ key: row.id, w: "full", gap: 2 }, [
                  ui.row({ w: "full", gap: 8, align: "center" }, [
                    ui.box({ w: 6, h: 6, radius: 3, fill: DOT[row.state] || "status-warning" }),
                    ui.text(row.title, {
                      size: 13,
                      weight: "medium",
                      color: "text-strong",
                      truncate: true,
                      shrink: true,
                    }),
                  ]),
                  ui.text(row.detail, { size: 12, color: "text-weak", truncate: true, pl: 14 }),
                  ...row.urls.map((url) =>
                    ui.row(
                      {
                        key: url,
                        role: "button",
                        label: `Open ${url}`,
                        gap: 4,
                        pl: 14,
                        align: "center",
                        hoverGroup: true,
                        onPress: view.Handler(() =>
                          Links.Open({ href: url, sessionId: props.sessionId }),
                        ),
                      },
                      [
                        ui.text(url, {
                          size: 12,
                          color: "text-interactive",
                          truncate: true,
                          shrink: true,
                        }),
                        ui.icon("arrow-up-right", {
                          size: 12,
                          color: "icon-weak",
                          revealOnHover: true,
                        }),
                      ],
                    ),
                  ),
                ]),
              ),
        ),
      );
    },
  });
});
