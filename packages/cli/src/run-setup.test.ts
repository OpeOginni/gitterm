import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { shellCommand, splitRunArguments, withSetup } from "./run-setup.js";

test("everything after gitterm's own options belongs to the command", () => {
  expect(splitRunArguments(["run", "--machine", "large", "-y", "npm", "test", "--watch"])).toEqual({
    own: ["run", "--machine", "large", "-y"],
    command: ["npm", "test", "--watch"],
  });
  expect(splitRunArguments(["sandbox", "run", "--", "--help"])).toEqual({
    own: ["sandbox", "run"],
    command: ["--help"],
  });
  expect(splitRunArguments(["run", "--help"]).own).toEqual(["run", "--help"]);
  // Other commands are left as they are.
  expect(splitRunArguments(["sandbox", "list", "--json"]).own).toEqual([
    "sandbox",
    "list",
    "--json",
  ]);
});

test("one argument is a shell command, several keep their quoting", () => {
  expect(shellCommand(["npm ci && npm test"])).toBe("npm ci && npm test");
  expect(shellCommand(["grep", "a b", "it's"])).toBe(`grep 'a b' 'it'"'"'s'`);
});

test("dependencies come from the nearest lockfile, and only from the checkout", () => {
  const file = (path: string) => ({ path, sha256: `hash of ${path}` });
  const files = ["bun.lock", "package.json", "apps/web/package.json", "tools/package-lock.json"];
  const web = withSetup("bun test", files.map(file), "apps/web");
  expect(web).toContain("bun install");
  expect(web).toContain("'hash of bun.lock'");
  expect(web).toEndWith("\nbun test");
  expect(
    withSetup("ls", [file("tools/package-lock.json"), file("tools/package.json")], ""),
  ).not.toContain("npm ci");
  expect(withSetup("cargo test", [file("Cargo.toml")], "crates/core")).toContain("rustup");
});

test("a lockfile put back after a failed install is installed again", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-run-setup-"));
  try {
    await mkdir(path.join(home, "project"));
    await mkdir(path.join(home, ".local/bin"), { recursive: true });
    // Like `npm ci`, it removes the dependencies before it can fail.
    await writeFile(
      path.join(home, ".local/bin/npm"),
      '#!/bin/sh\necho "$1" >> "$HOME/calls"\nrm -rf node_modules\n[ ! -e "$HOME/broken" ] && mkdir node_modules\n',
      { mode: 0o755 },
    );
    const run = (sha256: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          withSetup(
            'test -d "$HOME/project/node_modules"',
            [
              { path: "package.json", sha256: "package" },
              { path: "package-lock.json", sha256 },
            ],
            "",
          ),
        ],
        { env: { ...process.env, HOME: home } },
      ).status;

    expect(run("old")).toBe(0);
    expect(run("old")).toBe(0);
    expect(await readFile(path.join(home, "calls"), "utf8")).toBe("ci\n");

    await writeFile(path.join(home, "broken"), "");
    expect(run("new")).not.toBe(0);
    await rm(path.join(home, "broken"));
    expect(run("old")).toBe(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
