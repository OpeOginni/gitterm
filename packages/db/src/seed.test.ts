import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { npmInstallCommand, runTogether } from "@gitterm/schema/agent-install";
import { keepPrebuilt, seedImages, seedMachineProfiles } from "./seed";

test("reseeding preserves the image registered by compute:setup", () => {
  const gitterm = { image: "gitterm-opencode-server" };
  const seeded = { daytona: { image: "new-runtime" } };
  expect(keepPrebuilt({ gitterm }, seeded)).toEqual({ ...seeded, gitterm });
});

test("an extra profile marked default stays the provider's default", () => {
  const instabox = seedMachineProfiles.filter((profile) => profile.providerName === "InstaBox");
  expect(instabox.filter((profile) => profile.isDefault).map((profile) => profile.key)).toEqual([
    "standard",
  ]);
});

test("Pi workspaces get the gitterm CLI its instructions name", () => {
  const pi = seedImages.find((image) => image.name === "gitterm-pi")!;
  for (const [provider, metadata] of Object.entries(pi.providerMetadata))
    expect([provider, metadata.setupCommands?.join("\n")]).toEqual([
      provider,
      expect.stringContaining("@gitterm/cli@"),
    ]);
});

test("Pi and the CLI are one npm install, and no two apt runs overlap", () => {
  const pi = seedImages.find((image) => image.name === "gitterm-pi")!;
  for (const metadata of Object.values(pi.providerMetadata) as { setupCommands?: string[] }[]) {
    const commands = metadata.setupCommands!;
    expect(commands.join("\n").match(/npm install /g)).toHaveLength(1);
    for (const command of commands)
      expect(command.match(/apt-get update/g)?.length ?? 0).toBeLessThan(2);
  }
});

const run = (script: string) => spawnSync("bash", ["-c", script], { encoding: "utf8" });

test("commands run together all finish, and any that fails is the result", () => {
  const passed = run(`${runTogether("echo a", "sleep 0.2; echo b")}\necho after`);
  expect([passed.status, passed.stdout]).toEqual([0, "a\nb\nafter\n"]);
  // A step inside one fails it, as on its own, and the other still finishes first.
  for (const commands of [
    ["false\necho skipped", "sleep 0.2; echo b"],
    ["sleep 0.2; echo b", "false\necho skipped"],
  ]) {
    const failed = run(runTogether(...commands));
    expect([failed.status, failed.stdout]).toEqual([1, "b\n"]);
  }
});

test("OpenCode 2 is installed unless the machine has a released one", () => {
  // Stand-ins, so nothing is really installed and this machine's OpenCode is not asked.
  const installs = (version: string) => {
    const script = npmInstallCommand(["@opencode/cli@2", "'@gitterm/cli@<1.0.0'"]);
    return run(
      `bash() { echo '${version}'; }\nnode() { :; }\nnpm() { printf '%s ' "$@"; }\n${script}`,
    ).stdout;
  };
  // As the CLI prints it.
  expect(installs("opencode v2.6.7")).not.toContain("@opencode/cli");
  expect(installs("2.6.7")).not.toContain("@opencode/cli");
  for (const version of ["opencode v1.14.2", "12.0.1", "opencode v2.7.0-beta.1", "0.2.1", "2", ""])
    expect([version, installs(version)]).toEqual([
      version,
      expect.stringContaining("@opencode/cli@2 @gitterm/cli@<1.0.0"),
    ]);
  expect(installs("opencode v2.6.7")).toContain("@gitterm/cli@<1.0.0");
});
