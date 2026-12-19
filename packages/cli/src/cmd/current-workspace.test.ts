import { expect, mock, spyOn, test } from "bun:test";

const calls: string[] = [];
let applied = true;
const actual = await import("@gitterm/sdk");
mock.module("@gitterm/sdk", () => ({
  ...actual,
  createGittermWorkspaceClient: () => ({
    self: {
      setTitle: async (activity: string) => {
        calls.push(activity);
        return applied
          ? { name: `gitterm: ${activity}`, applied: true }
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
    await runCurrentWorkspaceRename({ activity: "fix login redirect" });
    expect(calls).toEqual(["fix login redirect"]);
    expect(done).toHaveBeenCalledWith("Renamed workspace to gitterm: fix login redirect");
    applied = false;
    await runCurrentWorkspaceRename({ activity: "fix login redirect" });
    expect(warned).toHaveBeenCalledWith(
      "Workspace name is locked by the user (My workspace); kept existing name.",
    );
  } finally {
    done.mockRestore();
    warned.mockRestore();
  }
});
