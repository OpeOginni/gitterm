import { expect, test } from "bun:test";
import type { SandboxRecord } from "@gitterm/sdk/sandbox/store";
import { previewLabel, sidebarRows, truncate } from "./sidebar";

const record = (overrides: Partial<SandboxRecord>): SandboxRecord => ({
  mode: "direct",
  provider: "e2b",
  account: "e2b",
  id: "sbx",
  name: "Sandbox",
  purpose: "",
  project: "/repo",
  sessionId: null,
  state: "running",
  publicPreviews: false,
  createdAt: "2026-11-03T10:00:00.000Z",
  expiresAt: null,
  snapshot: null,
  jobs: {},
  previews: {},
  updatedAt: "2026-11-03T10:00:00.000Z",
  ...overrides,
});

test("lists this checkout's live sandboxes, newest first, with how they are doing", () => {
  const now = Date.parse("2026-11-03T12:00:00.000Z");
  const rows = sidebarRows(
    [
      record({ id: "old", name: "Old", createdAt: "2026-11-03T09:00:00.000Z" }),
      record({
        id: "tests",
        name: "Integration tests",
        purpose: "run integration tests",
        repo: "gitterm",
        createdAt: "2026-11-03T11:00:00.000Z",
        jobs: { j1: { status: "running" } as SandboxRecord["jobs"][string] },
        previews: {
          p: { port: 3000, jobId: null, url: "https://3000-tests.example", public: true },
          q: { port: 5173, jobId: null, url: "https://5173-tests.example", public: false },
          r: {
            port: 8080,
            jobId: null,
            url: "https://8080-tests.gitterm.dev",
            public: false,
            viaGitterm: true,
          },
        },
      }),
      record({
        id: "paused",
        name: "Paused",
        mode: "managed",
        state: "paused",
        jobs: { j1: { status: "running" } as SandboxRecord["jobs"][string] },
        previews: { p: { port: 8080, jobId: null, url: "", public: false } },
      }),
      record({ id: "gone", state: "terminated" }),
      record({ id: "expired", expiresAt: "2026-11-03T11:59:00.000Z" }),
      record({ id: "elsewhere", project: "/other" }),
    ],
    "/repo",
    now,
  );
  expect(rows.map((row) => row.id)).toEqual(["tests", "paused", "old"]);
  expect(rows[0]).toEqual({
    id: "tests",
    title: "Integration tests",
    detail: "1 running · :3000 · :5173 · :8080 · E2B",
    state: "running",
    where: "E2B",
    running: 1,
    createdAt: "2026-11-03T11:00:00.000Z",
    expiresAt: null,
    // Each preview says whether it is public or served via GitTerm, so the GUI knows which open directly.
    previews: [
      {
        port: 3000,
        url: "https://3000-tests.example",
        label: null,
        public: true,
        viaGitterm: false,
      },
      {
        port: 5173,
        url: "https://5173-tests.example",
        label: null,
        public: false,
        viaGitterm: false,
      },
      {
        port: 8080,
        url: "https://8080-tests.gitterm.dev",
        label: null,
        public: false,
        viaGitterm: true,
      },
    ],
  });
  expect(rows[1]!.detail).toBe("paused · :8080 · GitTerm Cloud");
  // Billed to GitTerm, whichever provider runs it.
  expect(rows[1]).toMatchObject({ where: "GitTerm Cloud", running: 0, previews: [] });
});

const job = (command: string) => ({ command }) as SandboxRecord["jobs"][string];
const preview = (over: Partial<SandboxRecord["previews"][string]>) => ({
  port: 3000,
  jobId: null,
  url: "https://3000.example",
  public: false,
  ...over,
});

test("a preview is called by its name, else its command's first words, else nothing", () => {
  const jobs = {
    dev: job("bun run dev"),
    env: job("PORT=3000 npm run storybook --ci"),
    vite: job("vite --port 3000 --host"),
    long: job("supercalifragilistic-server --port 3000"),
  };
  expect(previewLabel(preview({ name: "Web app", jobId: "dev" }), jobs)).toBe("Web app");
  expect(previewLabel(preview({ jobId: "dev" }), jobs)).toBe("bun dev");
  expect(previewLabel(preview({ jobId: "env" }), jobs)).toBe("npm storybook");
  expect(previewLabel(preview({ jobId: "vite" }), jobs)).toBe("vite");
  expect(previewLabel(preview({ jobId: "long" }), jobs)).toBe("supercalifragilisti…");
  expect(previewLabel(preview({}), jobs)).toBeNull();
  expect(previewLabel(preview({ jobId: "gone" }), jobs)).toBeNull();
});

test("long text is cut to the sidebar width", () => {
  expect(truncate("abcdef", 4)).toBe("abc…");
  expect(truncate("abc", 4)).toBe("abc");
});
