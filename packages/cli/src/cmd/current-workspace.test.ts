import { expect, mock, spyOn, test } from "bun:test";

const calls: Array<{ activity: string; repo?: string }> = [];
let applied = true;
const actual = await import("@gitterm/sdk");
mock.module("@gitterm/sdk", () => ({
  ...actual,
  createGittermWorkspaceClient: () => ({
    self: {
      setTitle: async (activity: string, options?: { repo?: string }) => {
        calls.push({ activity, repo: options?.repo });
        return applied
          ? { name: `${options?.repo}: ${activity}`, applied: true }
          : { name: "My workspace", applied: false };
      },
    },
  }),
}));
const ui = await import("../ui.js");
const { runCurrentWorkspaceRename } = await import("./current-workspace.js");

test("workspace rename sends the activity, and says when the user's name is kept", async () => {
  const done = spyOn(ui, "success").mockImplementation(() => {});
  const warned = spyOn(ui, "warn").mockImplementation(() => {});
  try {
    await runCurrentWorkspaceRename({ activity: "fix login redirect", repo: "gitterm" });
    expect(calls).toEqual([{ activity: "fix login redirect", repo: "gitterm" }]);
    expect(done).toHaveBeenCalledWith("Renamed workspace to gitterm: fix login redirect");
    applied = false;
    await runCurrentWorkspaceRename({ activity: "fix login redirect", repo: "gitterm" });
    expect(warned).toHaveBeenCalledWith(
      "Workspace name is locked by the user (My workspace); kept existing name.",
    );
  } finally {
    done.mockRestore();
    warned.mockRestore();
  }
});

test("without --repo, repo is left to the server", async () => {
  calls.length = 0;
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runCurrentWorkspaceRename({ activity: "fix login redirect", json: true });
  } finally {
    log.mockRestore();
  }
  expect(calls).toEqual([{ activity: "fix login redirect", repo: undefined }]);
});
