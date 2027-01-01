import { expect, test } from "bun:test";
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
