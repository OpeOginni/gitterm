// This checkout's live sandboxes, in a session panel of OpenCode Desktop and the web app: the rows
// the terminal sidebar shows (src/sidebar.ts), read through the server plugin. It never calls a
// provider.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const REFRESH_MS = 3000;
/** Card lines start under the name, past the 10-point status slot and its gap. */
const INDENT = 18;
/** @type {Record<string, { label: string, color: Color, fill: Color, busy?: boolean }>} */
const STATUS = {
  running: { label: "Running", color: "status-success", fill: "status-success-bg" },
  pending: { label: "Creating", color: "status-info", fill: "status-info-bg", busy: true },
  paused: { label: "Paused", color: "status-warning", fill: "status-warning-bg" },
  deleting: { label: "Deleting", color: "status-danger", fill: "status-danger-bg", busy: true },
};
/** Logos in icons/; other providers get the app's generic cube. */
const PROVIDER_ICON = {
  e2b: "e2b",
  daytona: "daytona",
  modal: "modal",
  vercel: "vercel",
  gitterm: "gitterm",
};

/** One sandbox: name and status, repo and provider, running jobs, and its previews. */
function SandboxCard(row, open) {
  const status = STATUS[row.state] || STATUS.paused;
  const lines = [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      // A dot while it is up or paused; a spinning ring while it is being created or deleted.
      ui.row({ w: 10, h: 10, align: "center", justify: "center" }, [
        status.busy
          ? ui.icon("spinner", { size: 10, color: status.color })
          : ui.box({ w: 6, h: 6, radius: 3, fill: status.color }),
      ]),
      ui.text(row.title, {
        size: 13,
        weight: "medium",
        color: "text-strong",
        truncate: true,
        shrink: true,
        grow: 1,
      }),
      ui.row({ h: 18, px: 6, radius: 9, align: "center", fill: status.fill }, [
        ui.text(status.label, { size: 11, weight: "medium", color: status.color, noWrap: true }),
      ]),
    ]),
    ui.row({ w: "full", gap: 5, pl: INDENT, align: "center" }, [
      ui.icon(PROVIDER_ICON[row.provider] || "cube", { size: 12, color: "icon-weak" }),
      ui.text([row.repo, row.provider].filter(Boolean).join(" · "), {
        size: 12,
        color: "text-weak",
        truncate: true,
        shrink: true,
      }),
    ]),
  ];
  if (row.running > 0) {
    lines.push(
      ui.text(`${row.running} ${row.running === 1 ? "job" : "jobs"} running`, {
        size: 12,
        color: "text-weak",
        pl: INDENT,
      }),
    );
  }
  if (row.previews.length > 0) {
    lines.push(
      ui.row(
        { w: "full", gap: 6, pl: INDENT, pt: 2, wrap: true },
        row.previews.map((preview) =>
          ui.row(
            {
              key: preview.url,
              role: "button",
              label: `Open ${preview.url}`,
              help: `${preview.public ? "Public" : "Private: opens with your GitTerm login or access header"}\n${preview.url}`,
              h: 22,
              px: 8,
              gap: 4,
              radius: 11,
              align: "center",
              border: "border-weak",
              borderWidth: 1,
              hover: "surface-hover",
              press: "surface-press",
              onPress: open(preview.url),
            },
            [
              ui.icon(preview.public ? "globe" : "lock", { size: 12, color: "icon-weak" }),
              // "Web app :3000", or ":3000" for a preview with nothing to call it by.
              Boolean(preview.label) &&
                ui.text(preview.label, { size: 12, color: "text-interactive", noWrap: true }),
              ui.text(`:${preview.port}`, {
                size: 12,
                mono: true,
                color: preview.label ? "text-weak" : "text-interactive",
              }),
              ui.icon("arrow-up-right", { size: 12, color: "icon-weak" }),
            ],
          ),
        ),
      ),
    );
  }
  return ui.col(
    {
      key: row.id,
      w: "full",
      gap: 4,
      pad: 12,
      radius: 8,
      fill: "surface-1",
      border: "border-weak",
      borderWidth: 1,
    },
    lines,
  );
}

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
    title: "GitTerm Sandboxes",
    description: "This checkout's live GitTerm sandboxes",
    icon: "gitterm",
    render: (view, props) => {
      if (props.directory !== directory) {
        directory = props.directory;
        rows = [];
        task.spawn(refresh);
      }
      const open = (href) => view.Handler(() => Links.Open({ href, sessionId: props.sessionId }));
      return view.Memo("sandboxes", `${directory}:${changed.Version()}`, () =>
        ui.col({ w: "full", h: "full", fill: "bg-base", pad: 16, gap: 12, scrollY: true }, [
          ui.row({ w: "full", gap: 6, align: "center" }, [
            ui.icon("gitterm", { size: 14, color: "icon-base" }),
            ui.text("GitTerm Sandboxes", {
              size: 13,
              weight: "semibold",
              color: "text-strong",
              grow: 1,
            }),
            ui.text(`${rows.length} live`, { size: 12, color: "text-weak", tabular: true }),
          ]),
          ...(rows.length === 0
            ? [
                ui.text("No GitTerm sandboxes for this checkout yet.", {
                  size: 13,
                  color: "text-weak",
                }),
              ]
            : rows.map((row) => SandboxCard(row, open))),
        ]),
      );
    },
  });
});
