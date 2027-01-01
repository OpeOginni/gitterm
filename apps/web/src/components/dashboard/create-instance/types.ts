export type WorkspaceProfile = "standard" | "ssh-enabled";
export type EditorTarget = "vscode" | "neovim";
export type EditorTransportKind = "direct-ssh" | "proxycommand-ssh" | "managed-ssh";

export interface sshAccessSupport {
  supported: boolean;
  transportKind?: EditorTransportKind;
  label: string;
  description: string;
  requiresLocalBinaries?: string[];
}

// Result types for form submissions
export type CreateInstanceResult = {
  type: "workspace";
  workspaceId: string;
  userId: string;
  provider: string;
  agent: string;
};

export interface CreateInstanceFormProps {
  onSuccess: (result: CreateInstanceResult) => void;
  onCancel: () => void;
}

export interface AgentType {
  id: string;
  name: string;
  description?: string | null;
  serverOnly: boolean;
  provisionerKey?: string;
}

export interface CloudProvider {
  id: string;
  name: string;
  providerKey: string;
  supportsRegions: boolean;
  allowUserRegionSelection: boolean;
  autoPersistent?: boolean;
  supportsPersistence?: boolean;
  /** Where the provider runs workspaces, e.g. "EU". */
  location?: string | null;
  regions?: Region[];
  machineProfiles?: MachineProfile[];
  awsAccessProfiles?: Array<{ id: string; name: string; description: string; roleArn: string }>;
  sshAccessSupport?: sshAccessSupport;
  /** The user's own account on this provider, which runs and bills their workspaces here. */
  account?: { status: "connected" | "needs_reauth"; label: string | null } | null;
}

export interface MachineProfile {
  id: string;
  key: string;
  name: string;
  description?: string | null;
  vcpus?: number | null;
  memoryGb?: number | null;
  isDefault: boolean;
  /** False when the viewer's plan cannot use this size. */
  available?: boolean;
  /** Hourly price in millionths of a dollar; null when unpriced or without billing. */
  priceMicrosPerHour?: number | null;
  os?: "linux" | "macos" | "windows";
}

/** Agent names say how they run ("TTYD"); people pick by what they get. */
export const agentLabel = (name: string) => name.replace("(TTYD)", "in the terminal");

/** InstaBox bills a Mac on the user's own account for at least 24 hours. */
export const hasMacLease = (
  provider: Pick<CloudProvider, "providerKey" | "account"> | null | undefined,
  profile: Pick<MachineProfile, "os"> | null | undefined,
) =>
  provider?.providerKey === "instabox" &&
  provider.account?.status === "connected" &&
  profile?.os === "macos";

export const MAC_LEASE_NOTE = "24h minimum Mac lease · billed by InstaBox.";

/** "$0.120/h" from an hourly price in millionths of a dollar. */
export function formatHourlyPrice(priceMicrosPerHour: number): string {
  return `$${(priceMicrosPerHour / 1_000_000).toFixed(3)}/h`;
}

/** "4 vCPU · 8 GB", or null when the admin did not record the size. */
export function formatMachineSize(profile: {
  vcpus?: number | null;
  memoryGb?: number | null;
}): string | null {
  const parts = [
    profile.vcpus != null && `${profile.vcpus} vCPU`,
    profile.memoryGb != null && `${profile.memoryGb} GB`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface Region {
  id: string;
  name: string;
}

export interface GitInstallation {
  git_integration: {
    id: string;
    providerAccountLogin: string;
    providerInstallationId: string;
  };
}

export interface SubdomainPermissions {
  canUseCustomCloudSubdomain: boolean;
}

export interface Repository {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  pushedAt?: string | null;
}

export interface Branch {
  name: string;
  protected: boolean;
}

export interface ResolvedGitHubRepository {
  owner: string;
  repo: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
}

export const ICON_MAP: Record<string, string> = {
  t3code: "/t3-nightly.svg",
  opencode: "/opencode.svg",
  pi: "/pi.svg",
  shuvcode: "/opencode.svg",
  railway: "/railway.svg",
  cloudflare: "/cloudflare.svg",
  e2b: "/E2B.svg",
  daytona: "/daytona.svg",
  boat: "/boat.svg",
  blaxel: "/blaxel.svg",
  boxd: "/boxd.svg",
  instabox: "/instabox.svg",
  modal: "/modal.svg",
  namespace: "/namespace.svg",
  computesdk: "/computesdk.svg",
  "exe.dev": "/exe.png",
  exedev: "/exe.png",
  gcp: "/google-cloud.svg",
  "google cloud": "/google-cloud.svg",
  vercel: "/vercel.svg",
  aws: "/aws.svg",
  claude: "/claude.svg",
  gitterm: "/gitterm.svg",
};

const ICON_ENTRIES = Object.entries(ICON_MAP).sort((a, b) => b[0].length - a[0].length);

export const getIcon = (name: string): string => {
  const key = name.toLowerCase();
  for (const [k, v] of ICON_ENTRIES) {
    if (key === k || (k !== "pi" && key.includes(k))) return v;
  }
  return "/opencode.svg";
};

/**
 * Logo for a *model* provider (Anthropic, OpenAI, …). Files in /public are
 * named after the provider key; OAuth variants share the base provider's mark.
 * Returns null when we know there is no artwork so callers can fall back.
 */
const MODEL_PROVIDER_LOGO_ALIASES: Record<string, string> = {
  "openai-oauth": "openai",
  "openai-codex": "openai-codex",
  "github-copilot": "github-copilot",
  "opencode-console": "opencode",
  "xai-oauth": "xai",
  "cloudflare-ai-gateway": "cloudflare",
  "cloudflare-workers-ai": "cloudflare",
  claude: "anthropic",
};

export const getModelProviderLogo = (providerKey: string): string | null => {
  const key = providerKey.toLowerCase();
  const file = MODEL_PROVIDER_LOGO_ALIASES[key] ?? key;
  if (!file) return null;
  return `/${file}.svg`;
};
