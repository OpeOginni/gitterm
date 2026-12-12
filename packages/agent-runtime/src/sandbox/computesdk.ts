import { classifyFailure, SandboxProviderError } from "./types";

/** Bind a direct adapter to one account. Never use ComputeSDK's global router. */
export function directInstances<T extends { pause?(): Promise<void> }>(
  provider: string,
  instances: { getById(id: string): Promise<T | null> },
) {
  async function get(id: string) {
    try {
      const instance = await instances.getById(id);
      if (!instance) throw new SandboxProviderError("not_found", `${provider} sandbox not found.`);
      return instance;
    } catch (error) {
      throw classifyFailure(provider, error, "read the sandbox");
    }
  }

  return {
    get,
    async pause(id: string, before?: (instance: T) => Promise<void>) {
      const instance = await get(id);
      try {
        if (!instance.pause) throw new Error("Missing pause support");
        await before?.(instance);
        await instance.pause();
      } catch (error) {
        throw classifyFailure(provider, error, "stop the sandbox");
      }
    },
  };
}
