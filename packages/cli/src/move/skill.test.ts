import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installSkill, SKILL, skillDirectories } from "./skill.js";

let home = "";
afterEach(() => rm(home, { recursive: true, force: true }));

test("skills go to Claude Code and ~/.agents, not Pi's own folder", () => {
  expect(skillDirectories({ HOME: "/h", PI_CODING_AGENT_DIR: "/pi" })).toEqual([
    "/h/.claude/skills",
    "/h/.agents/skills",
  ]);
});

test("OpenCode moves with its tool, and only the user brings the session back", () => {
  const section = SKILL.split("\n## ").find((part) => part.startsWith("In OpenCode\n"));
  expect(section).toContain("Never run `gitterm move` or\n`gitterm return`");
  expect(section).toContain("`gitterm_cloud` tool with no arguments");
  expect(section).toContain("only the user can run it");
  expect(section).not.toContain("```sh");
});

test("setup removes the old Pi copies and leaves the user's skills alone", async () => {
  home = await mkdtemp(path.join(tmpdir(), "gitterm-skill-test-"));
  const pi = path.join(home, "pi-agent", "skills");
  const env = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, "pi-agent") };
  // An old copy of ours, from an earlier version with different text.
  await mkdir(path.join(pi, "gitterm-cloud"), { recursive: true });
  await writeFile(
    path.join(pi, "gitterm-cloud", "SKILL.md"),
    "---\nname: gitterm-cloud\n---\nRun `npx -y @gitterm/cli move`.\n",
  );
  // The user's own skill that happens to share the name, and one with extra files.
  await mkdir(path.join(pi, "gitterm-sandbox"), { recursive: true });
  await writeFile(
    path.join(pi, "gitterm-sandbox", "SKILL.md"),
    "---\nname: gitterm-sandbox\n---\nMine.\n",
  );
  await mkdir(path.join(pi, "other"), { recursive: true });
  await writeFile(path.join(pi, "other", "SKILL.md"), SKILL);

  const files = await installSkill(env);

  expect(existsSync(path.join(pi, "gitterm-cloud"))).toBe(false);
  expect(await readFile(path.join(pi, "gitterm-sandbox", "SKILL.md"), "utf8")).toContain("Mine.");
  expect(existsSync(path.join(pi, "other", "SKILL.md"))).toBe(true);
  expect(files.toSorted()).toEqual(
    [".agents", ".claude"]
      .flatMap((dir) =>
        ["gitterm-cloud", "gitterm-sandbox"].map((name) =>
          path.join(home, dir, "skills", name, "SKILL.md"),
        ),
      )
      .toSorted(),
  );
});

test("an old copy with the user's files next to it stays", async () => {
  home = await mkdtemp(path.join(tmpdir(), "gitterm-skill-test-"));
  const dir = path.join(home, ".pi", "agent", "skills", "gitterm-cloud");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), SKILL);
  await writeFile(path.join(dir, "notes.md"), "mine");

  await installSkill({ HOME: home });

  expect(existsSync(path.join(dir, "SKILL.md"))).toBe(true);
});
