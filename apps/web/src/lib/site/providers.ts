/**
 * Shared marketing data: sandbox providers and coding agents.
 *
 * Facts come from docs/agent-sandboxes.md. Keep them in sync with that file (and the docs
 * site), never invent capabilities here.
 */

export type SandboxProviderId =
  | "gitterm"
  | "gcp"
  | "e2b"
  | "daytona"
  | "vercel"
  | "boat"
  | "exedev"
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
  /** Supports direct accounts. */
  byoKey: boolean;
  /** Runs cloud workspaces. Modal and Namespace can't pause, so they run sandboxes only. */
  workspaces: boolean;
  /** Previews are always public. Otherwise they start private. */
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
    note: "Choose private or public previews. The sandbox expires even if a job is still running.",
  },
  {
    id: "daytona",
    name: "Daytona",
    logo: "/daytona.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Start from a snapshot with your dependencies installed. Previews can be private or public.",
  },
  {
    id: "vercel",
    name: "Vercel",
    logo: "/vercel.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: true,
    note: "Previews are always public. Your Vercel plan sets how long a sandbox can run.",
  },
  {
    id: "boat",
    name: "Boat",
    logo: "/boat.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Boat archives expired sandboxes. Destroy the sandbox to release its storage.",
  },
  {
    id: "exedev",
    name: "exe.dev",
    logo: "/exe.png",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Preview ports 3000 to 9999. With your own key, destroy the VM yourself to stop billing.",
  },
  {
    id: "modal",
    name: "Modal",
    logo: "/modal.svg",
    byoKey: true,
    workspaces: false,
    publicPreviews: false,
    note: "Request a GPU for your sandbox. Previews are private.",
  },
  {
    id: "blaxel",
    name: "Blaxel",
    logo: "/blaxel.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Idle sandboxes go into standby and wake on the next request with processes intact.",
  },
  {
    id: "namespace",
    name: "Namespace",
    logo: "/namespace.svg",
    byoKey: true,
    workspaces: false,
    publicPreviews: true,
    note: "Choose Arm or x86 for your build. Preview URLs are always public.",
  },
  {
    id: "boxd",
    name: "boxd",
    logo: "/boxd.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Pause a microVM and resume with its memory and running processes intact.",
  },
  {
    id: "instabox",
    name: "InstaBox",
    logo: "/instabox.svg",
    byoKey: true,
    workspaces: true,
    publicPreviews: false,
    note: "Add a GPU, or lease a dedicated Mac for at least 24 hours. Paused Linux machines keep their processes.",
  },
  {
    id: "aws",
    name: "AWS",
    logo: "/aws.svg",
    byoKey: false,
    workspaces: true,
    publicPreviews: false,
    note: "Self-host Gitterm to run in your own AWS account. Previews start private.",
  },
  {
    id: "gcp",
    name: "Google Cloud",
    logo: "/google-cloud.svg",
    byoKey: false,
    workspaces: true,
    publicPreviews: false,
    note: "Self-host Gitterm to run private Compute Engine VMs in your own VPC.",
  },
  {
    id: "gitterm",
    name: "Gitterm",
    logo: "/gitterm.svg",
    byoKey: false,
    workspaces: true,
    publicPreviews: false,
    note: "Use Gitterm Cloud without a provider key. Get job updates as commands finish.",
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
/** GitTerm's OpenCode plugin: sandbox tools, and /cloud. `gitterm setup` installs it too. */
export const INSTALL_OPENCODE = "opencode plugin add @gitterm/opencode";
export const GITHUB_URL = "https://github.com/OpeOginni/gitterm";
