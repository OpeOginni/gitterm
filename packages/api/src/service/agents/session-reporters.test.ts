import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PI_SESSIONS_SOURCE, T3_SESSIONS_SOURCE } from "./session-reporters";

const root = mkdtempSync(join(tmpdir(), "gitterm-session-reporters-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Loads a reporter as the workspace's Node does, without starting it. */
function load<T>(name: string, source: string): T {
  const file = join(root, name);
  writeFileSync(file, source);
  return createRequire(import.meta.url)(file) as T;
}

const lineage = (fields: Record<string, unknown> = {}) => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: "t",
  ...fields,
});

test("T3 counts the threads its sidebar lists", () => {
  const { countThreads } = load<{ countThreads(shell: unknown): number }>(
    "t3-sessions.cjs",
    T3_SESSIONS_SOURCE,
  );
  expect(
    countThreads({
      threads: [
        { lineage: lineage() },
        { lineage: lineage({ relationshipToParent: "fork", parentThreadId: "a" }) },
        { lineage: lineage({ relationshipToParent: "subagent", parentThreadId: "a" }) },
        { lineage: lineage({ sideChat: true }) },
        { lineage: lineage({ workflowStep: true }) },
      ],
      archivedThreads: [{ lineage: lineage() }],
    }),
  ).toBe(2);
  expect(countThreads({})).toBe(0);
});

test("Pi counts its session files in every project", () => {
  const { countSessions } = load<{ countSessions(dir: string): number }>(
    "pi-sessions.cjs",
    PI_SESSIONS_SOURCE,
  );
  const sessions = join(root, "sessions");
  expect(countSessions(sessions)).toBe(0);
  for (const [dir, file] of [
    ["--workspace-repo--", "2026-12-19T10-00-00-000Z_a.jsonl"],
    ["--workspace-repo--", "2026-12-19T11-00-00-000Z_b.jsonl"],
    ["--workspace-other--", "2026-12-19T12-00-00-000Z_c.jsonl"],
    ["--workspace-other--", "notes.txt"],
  ] as const) {
    mkdirSync(join(sessions, dir), { recursive: true });
    writeFileSync(join(sessions, dir, file), "{}\n");
  }
  expect(countSessions(sessions)).toBe(3);
});
