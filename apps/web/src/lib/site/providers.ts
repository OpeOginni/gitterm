/**
 * Shared marketing data: sandbox providers and coding agents.
 *
 * Facts come from docs/agent-sandboxes.md. Keep them in sync with that file (and the docs
 * site), never invent capabilities here.
 */

export type SandboxProviderId =
  | "e2b"
  | "daytona"
  | "vercel"
  | "boat"
  | "exe"
  | "modal"
  | "blaxel"
  | "namespace"
  | "boxd"
  | "instabox"
  | "aws";

export type SandboxProvider = {
  id: SandboxProviderId;
  name: string;
  logo: string;
  /** Bring-your-own-key ("direct") accounts are supported. AWS is managed only. */
  byoKey: boolean;
  /** Runs cloud workspaces. Modal and Namespace can't pause, so they run sandboxes only. */
  workspaces: boolean;
  /** Previews are always public (Vercel). Otherwise they start private. */
  publicPreviews: boolean;
  /** One-line summary for captions. */
  note: string;
};

export const SANDBOX_PROVIDERS: SandboxProvider[] = [
  {
    id: "e2b",
    name: "E2B",
    logo: "/E2B.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Private or public previews. Deleted at the end of its lifetime.",
  },
  {
    id: "daytona",
    name: "Daytona",
    logo: "/daytona.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Private or public previews. Deleted at the end of its lifetime.",
  },
  {
    id: "vercel",
    name: "Vercel",
    logo: "/vercel.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: true,
    note: "Public preview URLs. Stopped at the timeout, files discarded.",
  },
  {
    id: "boat",
    name: "Boat",
    logo: "/boat.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Private previews, public on a Gitterm plan. Archived at the TTL, storage kept until you destroy it.",
  },
  {
    id: "exe",
    name: "exe.dev",
    logo: "/exe.png",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Private previews on ports 3000 to 9999, public on a Gitterm plan. Never deleted by the provider.",
  },
  {
    id: "modal",
    name: "Modal",
    logo: "/modal.svg",
    byoKey: true,
    workspaces: false,
    publicPreviews: false,
    note: "Sandboxes only. Private previews. Deleted at the end of its lifetime, or when idle on a Gitterm server.",
  },
  {
    id: "blaxel",
    name: "Blaxel",
    logo: "/blaxel.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Private previews. Sleeps on its own when idle, deleted at the end of its lifetime.",
  },
  {
    id: "namespace",
    name: "Namespace",
    logo: "/namespace.svg",
    byoKey: true,
    workspaces: false,
    publicPreviews: true,
    note: "Sandboxes only. Public preview URLs. Deleted at the end of its lifetime, or when idle on a Gitterm server.",
  },
  {
    id: "boxd",
    name: "boxd",
    logo: "/boxd.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Private or public previews. Hibernates on pause, deleted at the end of its lifetime.",
  },
  {
    id: "instabox",
    name: "InstaBox",
    logo: "/instabox.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Linux Firecracker microVMs, GPUs and dedicated Apple Silicon macOS boxes (24-hour minimum lease). Private or public previews, stateful pause on Linux, snapshots.",
  },
  {
    id: "aws",
    name: "AWS",
    logo: "/aws.svg",
    byoKey: false,
    workspaces: true,
    publicPreviews: false,
    note: "One EC2 instance each in your own AWS account, through a self-hosted server. Keeps its disk, hibernates on pause, private previews.",
  },
];

export type AgentId = "opencode" | "pi" | "codex" | "claude";

/** Agents a cloud workspace can run. Codex and Claude Code run inside T3 Code. */
export const AGENTS: { id: AgentId; name: string; logo: string; viaT3: boolean }[] = [
  { id: "opencode", name: "OpenCode", logo: "/opencode.svg", viaT3: false },
  { id: "pi", name: "Pi", logo: "/pi.svg", viaT3: false },
  { id: "codex", name: "Codex", logo: "/openai-codex.svg", viaT3: true },
  { id: "claude", name: "Claude Code", logo: "/claude.svg", viaT3: true },
];

export const T3_LOGO = "/t3-nightly.svg";

/** Sets up every agent on the machine to move sessions to the cloud, and signs in. */
export const INSTALL_SETUP = "npx @gitterm/cli@latest setup";
/** GitTerm's OpenCode plugin: sandbox tools, and /move. `gitterm setup` installs it too. */
export const INSTALL_OPENCODE = "opencode plugin add @gitterm/opencode";
export const GITHUB_URL = "https://github.com/OpeOginni/gitterm";
