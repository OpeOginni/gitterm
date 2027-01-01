import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import { autoRun, recordRun } from "@gitterm/sdk";

type Shell = { command: string; workdir?: string; timeout?: number; background?: boolean };

/** A first run installs the project's dependencies, which the shell tool's default can cut short. */
const RUN_TIMEOUT_MS = 600_000;

/** Sends tests and checks this computer can't take well to a sandbox, while `gitterm sandbox auto` is on. */
export async function sendSlowChecks(ctx: Plugin.Context) {
  const running = new Map<string, number>();
  const shell = (event: { tool: string; input: unknown }) => {
    const input = event.input as Shell | undefined;
    if (!/^(shell|bash)$/.test(event.tool) || typeof input?.command !== "string") return undefined;
    return { input, cwd: path.resolve(ctx.location.directory, input.workdir ?? ".") };
  };
  // The command runs as written whenever this can't tell.
  const quietly = async (work: () => void | Promise<void>) => {
    try {
      await work();
    } catch (error) {
      console.error("GitTerm could not check where this command should run", error);
    }
  };
  await ctx.tool.hook("execute.before", (event) =>
    quietly(async () => {
      const call = shell(event);
      if (!call) return;
      const command = await autoRun(call.input.command, call.cwd);
      if (command)
        event.input = {
          ...call.input,
          command,
          timeout: Math.max(call.input.timeout ?? 0, RUN_TIMEOUT_MS),
        };
      else if (!call.input.background) running.set(event.id, Date.now());
    }),
  );
  await ctx.tool.hook("execute.after", (event) =>
    quietly(() => {
      const began = running.get(event.id);
      running.delete(event.id);
      const call = shell(event);
      if (!call || began === undefined) return;
      recordRun(call.input.command, call.cwd, Date.now() - began, event.status === "completed");
    }),
  );
}
