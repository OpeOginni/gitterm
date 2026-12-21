import type { SandboxRecord } from "@gitterm/sdk/sandbox/store";

export type SidebarRow = {
  id: string;
  title: string;
  detail: string;
  state: SandboxRecord["state"];
  /** The rest is for the desktop app's cards; the terminal shows only `detail`. */
  repo: string | null;
  provider: string;
  /** Jobs still running. */
  running: number;
  /** Previews with a URL to open. */
  previews: { port: number; url: string }[];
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
      // The name says what the sandbox is for; the line says how it is doing, then where.
      const detail = [
        record.state === "running" ? "" : record.state,
        running && record.state === "running" ? `${running} running` : "",
        ...Object.values(record.previews).map((preview) => `:${preview.port}`),
        record.provider,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        id: record.id,
        title: record.name,
        detail,
        state: record.state,
        repo: record.repo ?? null,
        provider: record.provider,
        running: record.state === "running" ? running : 0,
        previews: Object.values(record.previews)
          .filter((preview) => preview.url)
          .map(({ port, url }) => ({ port, url })),
      };
    });
}

export function truncate(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text;
}

/**
 * How the desktop app reads the same rows: its Sandboxes panel (gui/init.js) asks the server
 * plugin of the session's checkout, which reads the local records.
 */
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
  events: {},
} as const;
