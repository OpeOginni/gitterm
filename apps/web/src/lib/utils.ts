import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import env from "@gitterm/env/web";
import {
  agentProvisionerKeyForName,
  getAgentCapabilities,
} from "@gitterm/schema/agent-capabilities";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Workspace URL Utilities
 *
 * URLs are constructed from subdomain based on routing mode.
 * The backend handles proxying to the actual upstream.
 */

function getProtocolForBaseDomain(baseDomain: string): "http" | "https" {
  // local dev: "localhost:8888" or "127.0.0.1:8888"
  if (baseDomain.includes("localhost") || baseDomain.includes("127.0.0.1")) return "http";
  return "https";
}

/**
 * Construct a workspace URL from subdomain
 */
export function getWorkspaceUrl(subdomain: string): string {
  const protocol = getProtocolForBaseDomain(env.NEXT_PUBLIC_BASE_DOMAIN);
  if (env.NEXT_PUBLIC_ROUTING_MODE === "path") {
    return `${protocol}://${env.NEXT_PUBLIC_BASE_DOMAIN}/ws/${subdomain}`;
  }

  return `${protocol}://${subdomain}.${env.NEXT_PUBLIC_BASE_DOMAIN}`;
}

/** OpenCode expects /auth/connect at the origin root, so pairing links need workspace subdomains. */
export function supportsPairingLinks(): boolean {
  return env.NEXT_PUBLIC_ROUTING_MODE === "subdomain";
}

/**
 * Construct a workspace open port URL from subdomain and port
 */
export function getWorkspaceOpenPortUrl(subdomain: string, port: number): string {
  const protocol = getProtocolForBaseDomain(env.NEXT_PUBLIC_BASE_DOMAIN);
  if (env.NEXT_PUBLIC_ROUTING_MODE === "path") {
    return `${protocol}://${env.NEXT_PUBLIC_BASE_DOMAIN}/ws/${port}-${subdomain}`;
  }
  return `${protocol}://${port}-${subdomain}.${env.NEXT_PUBLIC_BASE_DOMAIN}`;
}

/**
 * Construct the command for attaching a local OpenCode 2 TUI to a workspace server.
 * The CLI reads the basic-auth password from OPENCODE_PASSWORD; `--server` has no password flag.
 */
export function getAttachCommand(
  subdomain: string,
  agentName: string,
  password?: string | null,
): string {
  const url = getWorkspaceUrl(subdomain);
  const passwordEnv = password ? `OPENCODE_PASSWORD='${password.replaceAll("'", `'"'"'`)}' ` : "";

  // TODO: Better agent name detection
  if (agentName.toLocaleLowerCase().includes("shuvcode")) {
    return `${passwordEnv}shuvcode --server ${url}`;
  }

  return `${passwordEnv}opencode --server ${url}`;
}

export function isT3Agent(agentName: string, provisionerKey?: string): boolean {
  const key = provisionerKey ?? agentProvisionerKeyForName(agentName);
  return getAgentCapabilities(key ?? "")?.access === "pairing";
}

export function isOpencodeAgent(agentName: string, provisionerKey?: string): boolean {
  return (provisionerKey ?? agentProvisionerKeyForName(agentName)) === "opencode";
}

/**
 * In-sandbox path of the cloned repo, for pasting into OpenCode's project
 * picker. Mirrors each provider's workspace layout (see packages/api/src/providers).
 * OpenCode expands `~/`, so E2B's /home/user/workspace is shown as ~/workspace;
 * Daytona's /workspace is not under the home dir and stays absolute.
 * Matches resolveProjectDirectory in packages/api/src/service/workspace-runtime.ts.
 */
export function getWorkspaceProjectPath(
  providerKey: string | undefined,
  repositoryUrl?: string | null,
  options?: { externalInstanceId?: string | null; os?: string | null },
): string {
  // Without a repository, these providers make an empty `workspace` directory instead.
  const repoName = repositoryUrl
    ? repositoryUrl
        .replace(/\/+$/, "")
        .split("/")
        .pop()
        ?.replace(/\.git$/i, "")
    : [
          "e2b",
          "gitterm",
          "daytona",
          "vercel",
          "boat",
          "exedev",
          "blaxel",
          "boxd",
          "instabox",
          "aws",
          "gcp",
        ].includes(providerKey ?? "")
      ? "workspace"
      : undefined;
  const isMacSandbox =
    options?.externalInstanceId?.startsWith("sandbox:daytona:mac-") ||
    options?.externalInstanceId?.startsWith("sandbox:instabox:mac-") ||
    ((providerKey === "daytona" || providerKey === "instabox") && options?.os === "macos");
  const base = isMacSandbox
    ? "/Users/Shared/gitterm/workspace"
    : providerKey === "e2b" || providerKey === "gitterm"
      ? "~/workspace"
      : providerKey === "vercel"
        ? "/vercel/sandbox"
        : providerKey === "boat"
          ? "/home/user"
          : providerKey === "exedev"
            ? "/home/exedev"
            : providerKey === "boxd"
              ? "/home/boxd"
              : providerKey === "instabox"
                ? "/data/home/workspace"
                : providerKey === "aws" || providerKey === "gcp"
                  ? "/home/node/workspace"
                  : "/workspace";
  return repoName ? `${base}/${repoName}` : base;
}

export function getT3PairingUrl(subdomain: string, token: string): string {
  if (!supportsPairingLinks()) throw new Error("T3Code requires subdomain routing");
  const host = encodeURIComponent(getWorkspaceUrl(subdomain));
  return `https://app.t3.codes/pair?host=${host}#token=${encodeURIComponent(token)}`;
}

/**
 * The desktop app's pairing link: `t3code://pair?pairingUrl=…`. It asks to add the workspace
 * as an environment, so its threads show in the sidebar beside the local ones.
 */
export function getT3DesktopPairingUrl(subdomain: string, token: string): string {
  if (!supportsPairingLinks()) throw new Error("T3Code requires subdomain routing");
  const pairingUrl = `${getWorkspaceUrl(subdomain)}/pair#token=${encodeURIComponent(token)}`;
  return `t3code://pair?${new URLSearchParams({ pairingUrl })}`;
}

export function getWorkspaceDisplayUrl(subdomain: string): string {
  if (env.NEXT_PUBLIC_ROUTING_MODE === "path") {
    return `${env.NEXT_PUBLIC_BASE_DOMAIN}/ws/${subdomain}`;
  }

  return `${subdomain}.${env.NEXT_PUBLIC_BASE_DOMAIN}`;
}
