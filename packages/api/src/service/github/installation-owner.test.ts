import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { db } from "@gitterm/db";
import * as env from "@gitterm/env/server";
import { GitHubAppService } from ".";

const realFetch = globalThis.fetch;
afterEach(() => {
  mock.restore();
  globalThis.fetch = realFetch;
});

const organization = { id: 7, account: { id: 900, type: "Organization" } };

/** A service whose user signed in as GitHub user 42, with their role on each repository. */
function setup(
  roles: Record<string, string>,
  { signIn = [{ id: "42" }], total = Object.keys(roles).length } = {},
) {
  const names = Object.keys(roles);
  const requests = { roles: 0, active: 0, most: 0 };
  spyOn(db, "select").mockImplementation((() => ({
    from: () => ({ where: async () => signIn }),
  })) as any);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname, searchParams } = new URL(input instanceof Request ? input.url : input);
    if (pathname === "/user/42") return Response.json({ login: "ada" });
    if (pathname === "/installation/repositories") {
      const start = (Number(searchParams.get("page")) - 1) * 100;
      const repositories = names
        .slice(start, start + 100)
        .map((name, i) => ({ id: start + i, name, owner: { login: "acme" } }));
      return Response.json({ total_count: total, repositories });
    }
    const repo = /^\/repos\/acme\/(.+)\/collaborators\/ada\/permission$/.exec(pathname)![1]!;
    requests.roles++;
    requests.most = Math.max(requests.most, ++requests.active);
    await Promise.resolve();
    requests.active--;
    if (roles[repo] === "error") return Response.json({ message: "no" }, { status: 403 });
    return Response.json({ permission: roles[repo] });
  }) as typeof fetch;
  const github = Object.create(GitHubAppService.prototype) as GitHubAppService;
  spyOn(github, "getUserToServerToken").mockResolvedValue({ token: "t", expiresAt: "" });
  return Object.assign(github, { requests });
}

test("a user connects their own account's installation, never someone else's", async () => {
  const github = setup({});
  expect(
    await github.canConnectInstallation("u", { id: 7, account: { id: 42, type: "User" } }),
  ).toBe(true);
  expect(
    await github.canConnectInstallation("u", { id: 8, account: { id: 43, type: "User" } }),
  ).toBe(false);
  // An enterprise's ID is not a user's, even when the numbers match.
  expect(
    await github.canConnectInstallation("u", { id: 9, account: { id: 42, type: "NO_TYPE" } }),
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

test("every repository of a large organization is checked, a few at a time", async () => {
  const roles = Object.fromEntries(Array.from({ length: 620 }, (_, i) => [`repo-${i}`, "admin"]));
  const all = setup(roles);
  expect(await all.canConnectInstallation("u", organization)).toBe(true);
  expect(all.requests.roles).toBe(620);
  expect(all.requests.most).toBeLessThanOrEqual(10);

  expect(
    await setup({ ...roles, "repo-619": "write" }).canConnectInstallation("u", organization),
  ).toBe(false);
  // The first repository they don't administer ends the check.
  const refused = setup({ ...roles, "repo-0": "read" });
  expect(await refused.canConnectInstallation("u", organization)).toBe(false);
  expect(refused.requests.roles).toBe(10);
});

test("an incomplete list or a failed role check never connects", async () => {
  expect(
    await setup({ shop: "admin" }, { total: 2 }).canConnectInstallation("u", organization),
  ).toBe(false);
  await expect(
    setup({ shop: "admin", site: "error" }).canConnectInstallation("u", organization),
  ).rejects.toThrow();
});

test("without a GitHub sign-in, only a self-hosted server connects", async () => {
  const github = setup({}, { signIn: [] });
  const managed = spyOn(env, "isManaged");
  managed.mockReturnValue(false);
  expect(await github.canConnectInstallation("u", organization)).toBe(true);
  managed.mockReturnValue(true);
  expect(await github.canConnectInstallation("u", organization)).toBe(false);
});
