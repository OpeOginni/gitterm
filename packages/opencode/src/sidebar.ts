import { SANDBOX_PROVIDER_NAMES, type SandboxRecord } from "@gitterm/sdk/sandbox/store";

export type SidebarRow = {
  id: string;
  title: string;
  detail: string;
  state: SandboxRecord["state"];
  /** The rest is for the desktop app's cards; the terminal shows only `detail`. */
  /** Where it runs: "GitTerm Cloud", or the provider of the user's own key ("E2B"). */
  where: string;
  running: number;
  createdAt: string;
  expiresAt: string | null;
  /** Previews with a URL; see `previewLabel`. */
  previews: {
    port: number;
    url: string;
    label: string | null;
    public: boolean;
    viaGitterm: boolean;
  }[];
};

/** Live sandboxes for one checkout, newest first, as short sidebar lines. */
export function sidebarRows(
  records: SandboxRecord[],
  project: string,
  now = Date.now(),
): SidebarRow[] {
  return records
    .filter(
      (record) =>
        record.project === project &&
        record.state !== "terminated" &&
        !(record.expiresAt && Date.parse(record.expiresAt) <= now),
    )
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((record) => {
      const running = Object.values(record.jobs).filter((job) => job.status === "running").length;
      const where =
        record.mode === "managed" || record.provider === "gitterm"
          ? "GitTerm Cloud"
          : (SANDBOX_PROVIDER_NAMES[record.provider] ?? record.provider);
      // The name says what the sandbox is for; the line says how it is doing, then where.
      const detail = [
        record.state === "running" ? "" : record.state,
        running && record.state === "running" ? `${running} running` : "",
        ...Object.values(record.previews).map((preview) => `:${preview.port}`),
        where,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        id: record.id,
        title: record.name,
        detail,
        state: record.state,
        where,
        running: record.state === "running" ? running : 0,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        previews: Object.values(record.previews)
          .filter((preview) => preview.url)
          .map((preview) => ({
            port: preview.port,
            url: preview.url,
            label: previewLabel(preview, record.jobs),
            public: preview.public,
            viaGitterm: Boolean(preview.viaGitterm),
          })),
      };
    });
}

/**
 * What a preview is: its name, else the first words of the command serving it ("bun dev" for
 * `bun run dev`), else nothing and the port alone says it.
 */
export function previewLabel(
  preview: SandboxRecord["previews"][string],
  jobs: SandboxRecord["jobs"],
): string | null {
  if (preview.name) return preview.name;
  const command = preview.jobId ? jobs[preview.jobId]?.command : undefined;
  if (!command) return null;
  const words = command
    .trim()
    .split(/\s+/)
    // Leave out what says little: `run`, VAR=value settings, flags and numbers such as the port.
    .filter((word) => word !== "run" && !/=|^-|^\d+$/.test(word))
    .slice(0, 2)
    .join(" ");
  return words ? truncate(words, 20) : null;
}

export function truncate(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

/** The RPC the GUI panel (gui/init.js) reads these rows through. */
export const SANDBOXES_RPC = {
  id: "gitterm.sandboxes",
  methods: {
    list: {
      input: { type: "object" as const, properties: {} },
      output: {
        type: "object" as const,
        properties: { rows: { type: "array" } },
        required: ["rows"],
      },
    },
  },
  events: {
    signedOut: {
      schema: {
        type: "object" as const,
        properties: { login: { type: "number" } },
        required: ["login"],
      },
    },
  },
} as const;
