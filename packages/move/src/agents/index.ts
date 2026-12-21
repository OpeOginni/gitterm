import { opencodeAgent } from "./opencode.js";
import { piAgent } from "./pi.js";
import type { AgentAdapter } from "./types.js";

/** Every agent whose sessions can move. Adding one is an adapter here. */
export const AGENTS: AgentAdapter[] = [piAgent, opencodeAgent];

export function agentByKey(key: string): AgentAdapter {
  if (key === "t3code")
    throw new Error(
      "T3 Code threads now move with T3 Code's own Continue on another machine. Use it in the cloud thread to bring this one back.",
    );
  const agent = AGENTS.find((item) => item.key === key);
  if (!agent)
    throw new Error(
      `Sessions of ${key} can't move yet. Supported: ${AGENTS.map((item) => item.key).join(", ")}.`,
    );
  return agent;
}

/** The agent and session this process runs in, when an agent runs the CLI itself. */
export function currentSession(env: NodeJS.ProcessEnv = process.env) {
  for (const agent of AGENTS) {
    const ref = agent.currentSession(env);
    if (ref) return { agent, ref };
  }
  return undefined;
}
