import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { db } from "@gitterm/db";
import { GitHubAppService } from ".";

const realFetch = globalThis.fetch;
afterEach(() => {
  mock.restore();
  globalThis.fetch = realFetch;
});

const organization = { id: 7, account: { id: 900, type: "Organization" } };

/** A service whose user signed in as GitHub user 42, with their role on each repository. */
function setup(roles: Record<string, string>, signIn: { id: string }[] = [{ id: "42" }]) {
  spyOn(db, "select").mockImplementation((() => ({
    from: () => ({ where: async () => signIn }),
  })) as any);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    const repo = /^\/repos\/acme\/(.+)\/collaborators\/ada\/permission$/.exec(pathname)?.[1];
    const body = pathname === "/user/42" ? { login: "ada" } : { permission: roles[repo!] };
    return Response.json(body);
  }) as typeof fetch;
  const github = Object.create(GitHubAppService.prototype) as GitHubAppService;
  spyOn(github, "getUserToServerToken").mockResolvedValue({ token: "t", expiresAt: "" });
  spyOn(github, "listAccessibleRepos").mockResolvedValue(
    Object.keys(roles).map((name) => ({ name, owner: "acme", private: true })) as any,
  );
  return github;
}

test("a user connects their own account's installation, never someone else's", async () => {
  const github = setup({});
  expect(
    await github.canConnectInstallation("u", { id: 7, account: { id: 42, type: "User" } }),
  ).toBe(true);
  expect(
    await github.canConnectInstallation("u", { id: 8, account: { id: 43, type: "User" } }),
  ).toBe(false);
});

test("an organization's installation needs admin on every repository it reaches", async () => {
  expect(
    await setup({ shop: "admin", site: "admin" }).canConnectInstallation("u", organization),
  ).toBe(true);
  expect(
    await setup({ shop: "admin", payroll: "none" }).canConnectInstallation("u", organization),
  ).toBe(false);
  // Repositories could be added later, so an installation that reaches none is not proof.
  expect(await setup({}).canConnectInstallation("u", organization)).toBe(false);
});
