import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_NAME_MAX,
  formatAgentActivityName,
  repositoryName,
  sanitizeWorkspaceName,
} from "./sandbox-name";

describe("repositoryName", () => {
  test.each([
    ["https://github.com/OpeOginni/gitterm.git", "gitterm"],
    ["https://github.com/OpeOginni/gitterm", "gitterm"],
    ["https://github.com/OpeOginni/gitterm/", "gitterm"],
    ["https://gitlab.com/group/sub/my-repo.git//", "my-repo"],
    ["git@github.com:OpeOginni/gitterm.git", "gitterm"],
    ["ssh://git@github.com/OpeOginni/gitterm.git", "gitterm"],
    ["OpeOginni/gitterm", "gitterm"],
    ["  OpeOginni/next.js  ", "next.js"],
    ["gitterm", "gitterm"],
  ])("%s -> %s", (url, name) => {
    expect(repositoryName(url)).toBe(name);
  });

  test.each([
    null,
    undefined,
    "",
    "   ",
    "https://github.com/",
    "owner/..",
    "owner/-bad",
    "a b/c d",
  ])("%p -> null", (url) => {
    expect(repositoryName(url)).toBeNull();
  });
});

describe("sanitizeWorkspaceName", () => {
  test("strips control characters, collapses whitespace and outer quotes", () => {
    expect(sanitizeWorkspaceName('  "My\u0000  \n workspace\u007f"  ')).toBe("My workspace");
    expect(sanitizeWorkspaceName("'quoted'")).toBe("quoted");
    expect(sanitizeWorkspaceName(`it's "fine"`)).toBe(`it's "fine"`);
  });

  test("never splits a code point", () => {
    const name = sanitizeWorkspaceName("🚀".repeat(WORKSPACE_NAME_MAX + 5));
    expect(Array.from(name)).toHaveLength(WORKSPACE_NAME_MAX);
    expect(name).toBe("🚀".repeat(WORKSPACE_NAME_MAX));
  });

  test("throws when nothing is left", () => {
    expect(() => sanitizeWorkspaceName("\u0001\u0002  ")).toThrow();
    expect(() => sanitizeWorkspaceName('""')).toThrow();
  });
});

describe("formatAgentActivityName", () => {
  test("composes repo and activity", () => {
    expect(
      formatAgentActivityName({
        repo: "https://github.com/OpeOginni/gitterm.git",
        activity: "Add workspace rename",
      }),
    ).toBe("gitterm: Add workspace rename");
    expect(formatAgentActivityName({ repo: "OpeOginni/gitterm", activity: "x" })).toBe(
      "gitterm: x",
    );
    expect(formatAgentActivityName({ repo: "gitterm", activity: "Fix CI." })).toBe(
      "gitterm: Fix CI",
    );
  });

  test("does not double the repo prefix", () => {
    expect(formatAgentActivityName({ repo: "gitterm", activity: "GitTerm: Fix CI" })).toBe(
      "gitterm: Fix CI",
    );
    expect(formatAgentActivityName({ repo: "gitterm", activity: "gitterm:Fix CI" })).toBe(
      "gitterm: Fix CI",
    );
    expect(formatAgentActivityName({ repo: "gitterm", activity: "GitTerm: gitterm: Fix CI" })).toBe(
      "gitterm: Fix CI",
    );
  });

  test("strips bidi overrides and zero-width characters", () => {
    expect(sanitizeWorkspaceName("\u202Eevil\u200B")).toBe("evil");
    expect(() => sanitizeWorkspaceName("\u200B\uFEFF")).toThrow();
  });

  test("requireActivity rejects activities that reduce to empty after prefix stripping", () => {
    expect(
      formatAgentActivityName({ repo: "gitterm", activity: "gitterm:", requireActivity: true }),
    ).toBeNull();
    expect(
      formatAgentActivityName({ repo: "gitterm", activity: "...", requireActivity: true }),
    ).toBeNull();
  });

  test("falls back to whichever part exists", () => {
    expect(formatAgentActivityName({ activity: "Fix CI" })).toBe("Fix CI");
    expect(formatAgentActivityName({ repo: "gitterm", activity: "..." })).toBe("gitterm");
    expect(formatAgentActivityName({ repo: null, activity: "\u0000" })).toBeNull();
    expect(formatAgentActivityName({})).toBeNull();
  });

  test("cleans a non-URL repo and caps its length", () => {
    expect(formatAgentActivityName({ repo: " my\u0000 project: ", activity: "Ship" })).toBe(
      "my project: Ship",
    );
    const long = formatAgentActivityName({ repo: "r".repeat(200), activity: "a" })!;
    expect(long.startsWith(`${"r".repeat(48)}: `)).toBe(true);
  });

  test("cuts the activity to 40 characters at a word, without trailing punctuation", () => {
    expect(
      formatAgentActivityName({
        repo: "gitterm",
        activity: "Investigate flaky websocket reconnect tests in CI pipeline",
      }),
    ).toBe("gitterm: Investigate flaky websocket reconnect");
    expect(
      formatAgentActivityName({ activity: "Investigate flaky websocket reconnect, then more" }),
    ).toBe("Investigate flaky websocket reconnect");
    expect(formatAgentActivityName({ activity: `ab ${"c".repeat(50)}` })).toBe(
      `ab ${"c".repeat(37)}`,
    );
  });
});
