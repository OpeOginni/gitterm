import { describe, expect, test } from "bun:test";
import {
  WORKSPACE_NAME_MAX,
  formatAgentActivity,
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

describe("formatAgentActivity", () => {
  test("cleans the activity and strips trailing punctuation", () => {
    expect(formatAgentActivity("Fix CI.")).toBe("Fix CI");
    expect(formatAgentActivity(' "Fix\u0000  login redirect" ')).toBe("Fix login redirect");
  });

  test("strips bidi overrides and zero-width characters", () => {
    expect(sanitizeWorkspaceName("\u202Eevil\u200B")).toBe("evil");
    expect(() => sanitizeWorkspaceName("\u200B\uFEFF")).toThrow();
  });

  test("returns null when nothing is left", () => {
    expect(formatAgentActivity("...")).toBeNull();
    expect(formatAgentActivity("\u0000")).toBeNull();
    expect(formatAgentActivity(null)).toBeNull();
    expect(formatAgentActivity(undefined)).toBeNull();
  });

  test("cuts the activity to 40 characters at a word, without trailing punctuation", () => {
    expect(formatAgentActivity("Investigate flaky websocket reconnect tests in CI pipeline")).toBe(
      "Investigate flaky websocket reconnect",
    );
    expect(formatAgentActivity("Investigate flaky websocket reconnect, then more")).toBe(
      "Investigate flaky websocket reconnect",
    );
    expect(formatAgentActivity(`ab ${"c".repeat(50)}`)).toBe(`ab ${"c".repeat(37)}`);
  });
});
