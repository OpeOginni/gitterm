import { describe, expect, test } from "bun:test";
import { isEmailAuthEnabled, isGitHubAuthEnabled, parseWebEnv } from "./web";

describe("web authentication configuration", () => {
  test("missing public deployment mode defaults to email-only self-hosted login", () => {
    const config = parseWebEnv({});
    expect(isEmailAuthEnabled(config)).toBe(true);
    expect(isGitHubAuthEnabled(config)).toBe(false);
  });

  test("managed web mode defaults to GitHub rather than email", () => {
    const config = parseWebEnv({ NEXT_PUBLIC_DEPLOYMENT_MODE: "managed" });
    expect(isEmailAuthEnabled(config)).toBe(false);
    expect(isGitHubAuthEnabled(config)).toBe(true);
  });

  test("managed deployments honor explicit authentication flags", () => {
    const config = parseWebEnv({
      NEXT_PUBLIC_DEPLOYMENT_MODE: "managed",
      NEXT_PUBLIC_ENABLE_EMAIL_AUTH: "true",
      NEXT_PUBLIC_ENABLE_GITHUB_AUTH: "false",
    });
    expect(isEmailAuthEnabled(config)).toBe(true);
    expect(isGitHubAuthEnabled(config)).toBe(false);
  });

  test("self-hosted mode remains email-only regardless of GitHub flags", () => {
    const config = parseWebEnv({
      NEXT_PUBLIC_DEPLOYMENT_MODE: "self-hosted",
      NEXT_PUBLIC_ENABLE_EMAIL_AUTH: "false",
      NEXT_PUBLIC_ENABLE_GITHUB_AUTH: "true",
    });
    expect(isEmailAuthEnabled(config)).toBe(true);
    expect(isGitHubAuthEnabled(config)).toBe(false);
  });

  test("a setting the Docker image fills in at start counts as unset, and a typo is an error", () => {
    const placeholder = { NEXT_PUBLIC_DEPLOYMENT_MODE: "__NEXT_PUBLIC_DEPLOYMENT_MODE__" };
    expect(parseWebEnv(placeholder).NEXT_PUBLIC_DEPLOYMENT_MODE).toBe("self-hosted");
    expect(() => parseWebEnv({ NEXT_PUBLIC_DEPLOYMENT_MODE: "manged" })).toThrow("manged");
  });
});
