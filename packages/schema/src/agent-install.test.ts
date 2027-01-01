import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { npmInstallCommand, runTogether } from "./agent-install";

const temporary = mkdtempSync(path.join(tmpdir(), "gitterm-agent-install-"));
afterAll(() => rmSync(temporary, { recursive: true, force: true }));
const run = (script: string, shell = "bash") =>
  spawnSync(shell, ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: temporary },
  });

const APT = "for i in 1 2 3 4 5; do echo apt $i; echo apt warning $i >&2; sleep 0.05; done";
const NPM = "echo npm error E404 >&2; exit 1";

test("a failed command's output is not lost among the others'", () => {
  for (const shell of ["bash", "sh"])
    for (const commands of [
      [APT, NPM],
      [NPM, APT],
      // The browser terminal's own pair runs inside Pi's.
      [`${runTogether(APT, NPM)}`, "echo other >&2"],
    ]) {
      const failed = run(`set -e\n${runTogether(...commands)}\necho after`, shell);
      expect(failed.status).toBe(1);
      expect(failed.stderr.trim().split("\n").at(-1)).toBe("npm error E404");
      expect(failed.stderr).not.toContain("other");
      expect(failed.stdout).not.toContain("after");
      const merged = run(`{ ${runTogether(...commands)}\n} 2>&1`, shell).stdout;
      expect(merged).toContain("apt warning 5");
      expect(merged.trim().split("\n").at(-1)).toBe("npm error E404");
    }
  expect(readdirSync(temporary)).toEqual([]);
});

test("a script goes on after commands that pass, with its own exit trap", () => {
  const passed = run(
    `trap 'echo mine' EXIT\nset -e\n${runTogether("echo a >&2", "echo b")}\necho after`,
  );
  expect([passed.status, passed.stdout]).toEqual([0, "a\nb\nafter\nmine\n"]);
  expect(readdirSync(temporary)).toEqual([]);
});

test("only a released OpenCode 2.4.5 or newer is kept", () => {
  // Stand-ins, so nothing is really installed and this machine's OpenCode is not asked.
  const kept = (version: string) =>
    !run(
      `bash() { echo '${version}'; }\nnode() { :; }\nnpm() { echo "$@"; }\n${npmInstallCommand(["@opencode/cli@2"])}`,
    ).stdout.includes("@opencode/cli@2");
  const versions = (...list: string[]) => list.map((version) => [version, kept(version)]);
  for (const [version, keep] of versions("2.4.5", "opencode v2.4.10", "v2.5.0", "2.10.0", "2.44.1"))
    expect([version, keep]).toEqual([version, true]);
  for (const [version, keep] of versions(
    "2.0.0",
    "2.0.0-alpha",
    "opencode v2.4.4",
    "2.3.99",
    "2.4.5-rc.1",
    "2.5.0-beta.1",
    "1.14.2",
    "3.0.0",
    "",
  ))
    expect([version, keep]).toEqual([version, false]);
});
