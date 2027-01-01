import { afterAll, expect, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const requests: string[] = [];
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    expect(request.headers.get("x-internal-key")).toBe("reaper-test-key");
    const procedures = new URL(request.url).pathname.replace("/trpc/", "").split(",");
    const results = procedures.map((procedure) => {
      requests.push(procedure);
      const data =
        procedure === "internal.retryWorkspaceTerminations"
          ? { terminated: 0, failed: 0 }
          : procedure === "internal.keepAlwaysOnWorkspacesAlive"
            ? { renewed: 0 }
            : procedure === "internal.settleProviderPausedWorkspaces"
              ? { paused: 0, agentExited: [] }
              : procedure === "internal.runBillingTasks"
                ? { notices: 0, sent: 0 }
                : procedure === "internal.sweepAwsResourcesInternal"
                  ? {
                      retriedWorkspaces: 0,
                      runtimeSecretsDeleted: 0,
                      servicesDeleted: 0,
                      taskDefinitionsDeregistered: 0,
                      rulesDeleted: 0,
                      targetGroupsDeleted: 0,
                      accessPointsDeleted: 0,
                      cleanupFailures: [],
                      unresolvedCleanupCount: 0,
                    }
                  : [];
      return { result: { data } };
    });
    return Response.json(results);
  },
});
afterAll(() => api.stop(true));

async function startReaper(idle = true) {
  const entry = process.env.GITTERM_REAPER_TEST_BUNDLED
    ? "apps/worker/dist/idle-reaper.mjs"
    : "apps/worker/src/idle-reaper.ts";
  const child = Bun.spawn([process.execPath, "--no-env-file", resolve(root, entry)], {
    cwd: root,
    env: {
      NODE_ENV: "production",
      DEPLOYMENT_MODE: "managed",
      SERVER_URL: api.url.origin,
      INTERNAL_API_KEY: "reaper-test-key",
      REAP_INTERVAL_MINUTES: "0",
      ENABLE_IDLE_REAPING: String(idle),
      DOTENV_CONFIG_PATH: resolve(root, ".reaper-startup-test-no-env"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);
  return stdout;
}

test("managed idle reaper starts without API server or Polar credentials", async () => {
  const stdout = await startReaper();
  expect(stdout).toContain("Pass completed. Lifecycle transitions: 0");
  expect(requests).toContain("internal.getIdleWorkspaces");
  expect(requests).toContain("internal.runBillingTasks");
  expect(requests).toContain("internal.settleProviderPausedWorkspaces");
  expect(requests).toContain("internal.retryWorkspaceTerminations");
});

test("idle reaping can be disabled without disabling billing and cleanup", async () => {
  const before = requests.length;
  expect(await startReaper(false)).toContain("Idle reaping disabled");
  const called = requests.slice(before);
  expect(called).not.toContain("internal.getIdleWorkspaces");
  expect(called).not.toContain("internal.getLongTermInactiveWorkspaces");
  expect(called).toContain("internal.runBillingTasks");
  expect(called).toContain("internal.getAutoTerminateDueWorkspaces");
  expect(called).toContain("internal.retryWorkspaceTerminations");
});
