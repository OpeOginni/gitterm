import { describe, expect, test } from "bun:test";
import {
  AGENT_ACTIVITY_MAX,
  WORKSPACE_NAME_MAX,
  formatAgentActivityName,
  repositoryName,
  sanitizeAgentActivity,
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

  test("truncates at a word boundary past 60% of the limit", () => {
    expect(sanitizeWorkspaceName("alpha beta gamma delta", 15)).toBe("alpha beta");
    expect(sanitizeWorkspaceName("alpha beta gamma", 16)).toBe("alpha beta gamma");
    expect(sanitizeWorkspaceName("alpha beta gamma delta", 16)).toBe("alpha beta gamma");
  });

  test("hard-cuts when the last space is too early", () => {
    expect(sanitizeWorkspaceName("ab cdefghijklmnop", 10)).toBe("ab cdefghi");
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

describe("sanitizeAgentActivity", () => {
  test("strips trailing punctuation", () => {
    expect(sanitizeAgentActivity("Fixing login redirect.")).toBe("Fixing login redirect");
    expect(sanitizeAgentActivity("Refactor auth -- ;:")).toBe("Refactor auth");
  });

  test("keeps activity within the limit on a word boundary", () => {
    const activity = sanitizeAgentActivity(
      "Investigate flaky websocket reconnect tests in CI pipeline",
    );
    expect(activity).toBe("Investigate flaky websocket reconnect");
    expect(activity.length).toBeLessThanOrEqual(AGENT_ACTIVITY_MAX);
  });

  test("does not leave punctuation after cutting", () => {
    expect(sanitizeAgentActivity("Fix auth, then add more tests please", 10)).toBe("Fix auth");
  });

  test("returns empty for nothing printable", () => {
    expect(sanitizeAgentActivity(" ...\u0000 ")).toBe("");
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

  test("respects maxActivityLength and the overall limit", () => {
    expect(
      formatAgentActivityName({
        repo: "gitterm",
        activity: "Investigate flaky websocket reconnect tests",
        maxActivityLength: 20,
      }),
    ).toBe("gitterm: Investigate flaky");
    const name = formatAgentActivityName({
      repo: "gitterm",
      activity: "word ".repeat(60),
      maxActivityLength: 500,
    })!;
    expect(name.length).toBeLessThanOrEqual(WORKSPACE_NAME_MAX);
  });
});
