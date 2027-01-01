import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Machine } from "../machine.js";

// A stand-in `t3` that links anything and lists one environment, under the name T3 shows.
const dir = mkdtempSync(path.join(tmpdir(), "gitterm-t3-test-"));
const bin = path.join(dir, "t3");
writeFileSync(
  bin,
  `#!/bin/sh
if [ "$1 $2" = "environment unlink" ] && [ "$3" = "env-1" ]; then
  touch "$T3CODE_HOME/removed"
elif [ -f "$T3CODE_HOME/removed" ]; then
  echo '[]'
elif [ "$1 $2" = "environment list" ]; then
  echo '[{"environmentId":"env-1","label":"repo · GitTerm","urls":["https://760d0112.gitterm.dev/"]}]'
fi
`,
  { mode: 0o755 },
);
const saved = {
  cli: process.env.T3CODE_CLI_PATH,
  home: process.env.T3CODE_HOME,
  user: process.env.HOME,
};
process.env.HOME = dir;
process.env.T3CODE_CLI_PATH = bin;
process.env.T3CODE_HOME = dir;
afterAll(() => {
  if (saved.user === undefined) delete process.env.HOME;
  else process.env.HOME = saved.user;
  // Later test files in this process get this machine's T3 Code back.
  if (saved.cli === undefined) delete process.env.T3CODE_CLI_PATH;
  else process.env.T3CODE_CLI_PATH = saved.cli;
  if (saved.home === undefined) delete process.env.T3CODE_HOME;
  else process.env.T3CODE_HOME = saved.home;
  rmSync(dir, { recursive: true, force: true });
});

const { pairEnvironment, unpairEnvironment } = await import("./t3.js");

test("linking names the workspace's T3 environment and returns the name T3 shows", async () => {
  const sent: unknown[] = [];
  const remote = {
    agent: async (_script: string, op: string, input: unknown) => {
      sent.push({ op, input });
      return { pairingCode: "code", projectId: "project-1" };
    },
  } as unknown as Machine;

  const linked = await pairEnvironment(remote, {
    workspaceId: "ws-1",
    url: "https://760d0112.gitterm.dev",
    cwd: "/workspace/repo",
    access: "full-access",
    name: "repo · GitTerm",
  });

  expect(sent).toEqual([
    {
      op: "pair",
      input: {
        scopes: [
          "orchestration:read",
          "orchestration:operate",
          "settings:write",
          "source-control:write",
        ],
        cwd: "/workspace/repo",
        name: "repo · GitTerm",
      },
    },
  ]);
  expect(linked).toEqual({
    environmentId: "env-1",
    environmentName: "repo · GitTerm",
    projectId: "project-1",
  });
  await unpairEnvironment("ws-1", async () => {
    throw new Error("Runtime unavailable");
  });
});
