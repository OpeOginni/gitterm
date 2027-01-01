import { afterEach, describe, expect, test } from "bun:test";
import { checkGitHubRepositoryWithToken } from ".";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("inline GitHub repository credentials", () => {
  test("authenticates repository, branch, and commit validation", async () => {
    const requests: Request[] = [];
    globalThis.fetch = (async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(
        request.url.includes("/branches/")
          ? { commit: { sha: "a".repeat(40) } }
          : request.url.includes("/commits/")
            ? { sha: "a".repeat(40) }
            : { default_branch: "main" },
      );
    }) as typeof fetch;

    const result = await checkGitHubRepositoryWithToken(
      "https://github.com/acme/private-repo",
      "github-pat",
      "main",
      "a".repeat(40),
    );

    expect(result).toEqual({
      valid: true,
      exists: true,
      canClone: true,
      branchExists: true,
      commitExists: true,
      headSha: "a".repeat(40),
    });
    expect(requests).toHaveLength(3);
    expect(
      requests.every((request) => request.headers.get("authorization") === "token github-pat"),
    ).toBeTrue();
  });

  test("uses the credential to resolve the default branch's head", async () => {
    const requests: Request[] = [];
    globalThis.fetch = (async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json(
        request.url.includes("/branches/")
          ? { commit: { sha: "b".repeat(40) } }
          : { default_branch: "trunk" },
      );
    }) as typeof fetch;

    expect(
      await checkGitHubRepositoryWithToken("https://github.com/acme/private-repo", "github-pat"),
    ).toMatchObject({ exists: true, branchExists: true, headSha: "b".repeat(40) });
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/repos/acme/private-repo",
      "/repos/acme/private-repo/branches/trunk",
    ]);
    expect(
      requests.every((request) => request.headers.get("authorization") === "token github-pat"),
    ).toBeTrue();
  });

  test("an inaccessible repository is reported even when its branch request answers", async () => {
    globalThis.fetch = (async (input, init) =>
      new Request(input, init).url.includes("/branches/")
        ? Response.json({ commit: { sha: "b".repeat(40) } })
        : Response.json({ message: "Not Found" }, { status: 404 })) as typeof fetch;

    expect(
      await checkGitHubRepositoryWithToken(
        "https://github.com/acme/private-repo",
        "github-pat",
        "main",
      ),
    ).toMatchObject({ valid: true, exists: false, canClone: false, headSha: null });
  });
});
