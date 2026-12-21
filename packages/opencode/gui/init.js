// GitTerm Sandboxes panel for OpenCode Desktop and the web app. Rows come from the server
// plugin's `gitterm.sandboxes` RPC (src/sidebar.ts).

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

/** "2 hours ago", "in 40 minutes": the largest whole unit, in the app's language. */
function relative(i18n, iso) {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  const size = Math.abs(seconds);
  if (size < 60) return seconds < 0 ? "just now" : i18n.RelativeTime(1, "minute");
  const [unit, per] = size < 3600 ? ["minute", 60] : size < 86400 ? ["hour", 3600] : ["day", 86400];
  return i18n.RelativeTime(Math.trunc(seconds / per), unit);
}

function SandboxCard(row, open, i18n) {
  const status = STATUS[row.state] || STATUS.paused;
  const lines = [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.row({ w: 10, h: 10, align: "center", justify: "center" }, [
        status.busy
          ? ui.loader({ size: 10 })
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
    ui.text(
      [
        row.where,
        `created ${relative(i18n, row.createdAt)}`,
        row.expiresAt && `expires ${relative(i18n, row.expiresAt)}`,
      ]
        .filter(Boolean)
        .join(" · "),
      {
        size: 12,
        color: "text-weak",
        truncate: true,
        pl: INDENT,
        help: `Created ${i18n.Date(Date.parse(row.createdAt), "monthDayTime")}`,
      },
    ),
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
    const proxyHints = [];
    lines.push(
      ui.row(
        { w: "full", gap: 6, pl: INDENT, pt: 2, wrap: true },
        row.previews.map((preview) => {
          const direct = Boolean(preview.public || preview.viaGitterm);
          const proxyCommand = `gitterm sandbox preview ${row.id} ${preview.port} --serve`;
          if (!direct) {
            proxyHints.push({ port: preview.port, command: proxyCommand });
          }
          return ui.row(
            direct
              ? {
                  key: preview.url,
                  role: "button",
                  label: `Open ${preview.url}`,
                  help: `${preview.public ? "Public" : "Private: opens with your GitTerm login"}\n${preview.url}`,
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
                }
              : {
                  key: preview.url,
                  help: `Private preview: requires an access header.\nOpen via local proxy: ${proxyCommand}`,
                  h: 22,
                  px: 8,
                  gap: 4,
                  radius: 11,
                  align: "center",
                  border: "border-weak",
                  borderWidth: 1,
                },
            [
              Boolean(preview.label) &&
                ui.text(preview.label, {
                  size: 12,
                  color: direct ? "text-interactive" : "text-weak",
                  noWrap: true,
                }),
              ui.text(`:${preview.port}`, {
                size: 12,
                mono: true,
                color: !direct || preview.label ? "text-weak" : "text-interactive",
              }),
            ],
          );
        }),
      ),
    );
    for (const hint of proxyHints) {
      lines.push(
        ui.text(`Private :${hint.port} — open locally with: ${hint.command}`, {
          size: 11,
          color: "text-weak",
          pl: INDENT,
        }),
      );
    }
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
  const I18n = ctx.GetService("I18n");
  const changed = ctx.CreateSignal();
  let directory = "";
  let rows = [];
  let minute = 0;

  const refresh = async () => {
    const shown = directory;
    if (!shown) return;
    const res = await Server.RpcAsync("gitterm.sandboxes", "list", {}, { directory: shown });
    const next = (res.ok && res.json && res.json.output && res.json.output.rows) || [];
    if (shown !== directory) return;
    // Redraw when the rows change, and each minute so "created … ago" keeps up.
    const now = Math.floor(Date.now() / 60_000);
    if (JSON.stringify(next) === JSON.stringify(rows) && now === minute) return;
    rows = next;
    minute = now;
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
    render: (view, props) => {
      if (props.directory !== directory) {
        directory = props.directory;
        rows = [];
        task.spawn(refresh);
      }
      const open = (href) => view.Handler(() => Links.Open({ href, sessionId: props.sessionId }));
      return view.Memo("sandboxes", `${directory}:${changed.Version()}`, () =>
        ui.col({ w: "full", h: "full", fill: "bg-base", pad: 16, gap: 12, scrollY: true }, [
          ui.row({ w: "full", align: "center" }, [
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
            : rows.map((row) => SandboxCard(row, open, I18n))),
        ]),
      );
    },
  });
});
