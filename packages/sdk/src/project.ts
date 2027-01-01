import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/**
 * What GitTerm may do in each project, kept on this machine only (never in the repository), in
 * `~/.config/gitterm/projects.json`, keyed by the checkout's root:
 *
 * ```json
 * { "/Users/me/code/shop": { "cloud": false, "approved": ["gitterm/@default", "modal"] } }
 * ```
 *
 * `approved` is what the user chose "Always" for; see `projectApproves`. The entry `"*"` is for
 * every project on this computer, and holds the `monthlyLimit` in dollars for what runs without
 * asking, and `auto`, which sends agents' tests and checks when this computer can't take them well,
 * with `autoApproved`, the scope the user allowed for those alone.
 * A Git worktree shares its main checkout's entry.
 *
 * Every GitTerm integration honours it: the CLI, the OpenCode plugin, Pi's extension and the
 * skills. `gitterm project disable|enable` changes it.
 */
export type ProjectFeature = "sandbox" | "cloud";

export type ProjectSettings = {
  /** Remote sandboxes for the local agent. On unless turned off. */
  sandbox: boolean;
  /** Moving sessions to cloud workspaces. On unless turned off. */
  cloud: boolean;
  /** What the user chose "Always" for there; see `projectApproves`. */
  approvals: string[];
  /** The project root the switches are saved for, or null when none are. */
  root: string | null;
};

/** `approved: true` is from before approvals named a machine. */
type Saved = Record<
  string,
  Partial<Record<ProjectFeature, boolean>> & {
    approved?: true | string[];
    /** Only on `EVERYWHERE`. Null is no limit. */
    monthlyLimit?: number | null;
    /** Only on `EVERYWHERE`. */
    auto?: boolean;
    /** Only on `EVERYWHERE`, and only while `auto` is on. */
    autoApproved?: string;
  }
>;

const EVERYWHERE = "*";

/**
 * Stands for an account's default machine where a machine is named. Machine names have no `@`, so
 * one that is itself called `default` is never taken for it.
 */
export const ACCOUNT_DEFAULT = "@default";

/** An approval saved before approvals named a machine. */
const ANY_DEFAULT = "*";
const savedApprovals = (entry: Saved[string]) =>
  entry.approved === true ? [ANY_DEFAULT] : (entry.approved ?? []);

export function projectsFilePath(): string {
  return path.join(process.env.HOME || homedir(), ".config", "gitterm", "projects.json");
}

function load(): Saved {
  let text: string;
  try {
    text = readFileSync(projectsFilePath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(text) as Saved;
  } catch (error) {
    throw new Error(`${projectsFilePath()} is not valid JSON.`, { cause: error });
  }
}

const real = (directory: string) => {
  try {
    return realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
};

/** The main checkout when `directory` is the root of a linked Git worktree, else `directory`. */
function mainCheckout(directory: string): string {
  let pointer: string;
  try {
    pointer = readFileSync(path.join(directory, ".git"), "utf8");
  } catch {
    return directory;
  }
  const common = /^gitdir: (.+)[\\/]worktrees[\\/][^\\/]+\s*$/.exec(pointer)?.[1];
  return common ? real(path.resolve(directory, common).replace(/[\\/]\.git$/, "")) : directory;
}

/** Where `directory` is in its main checkout, so that every worktree shares what is saved for it. */
export function sharedCheckout(directory: string): string {
  const here = real(directory);
  for (let dir = here; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git")))
      return path.join(mainCheckout(dir), path.relative(dir, here));
    if (path.dirname(dir) === dir) return here;
  }
}

/**
 * The switches for the project `directory` is in: those saved for it, for the checkout it is a
 * worktree of, or for the nearest folder above it. A broken file is an error, never a silent "on".
 */
export function projectSettings(directory: string): ProjectSettings {
  const saved = load();
  for (let dir = real(directory); ; dir = path.dirname(dir)) {
    const entry = saved[dir] ?? saved[mainCheckout(dir)];
    if (entry)
      return {
        sandbox: entry.sandbox !== false,
        cloud: entry.cloud !== false,
        approvals: savedApprovals(entry),
        root: dir,
      };
    if (path.dirname(dir) === dir) return { sandbox: true, cloud: true, approvals: [], root: null };
  }
}

/** Changes what is saved for the project at `root`; an empty entry is removed. */
function update(root: string, change: (entry: Saved[string]) => void) {
  const key = mainCheckout(real(root));
  write(key, change);
  return projectSettings(key);
}

function write(key: string, change: (entry: Saved[string]) => void) {
  const saved = load();
  const entry = { ...saved[key] };
  change(entry);
  if (Object.keys(entry).length) saved[key] = entry;
  else delete saved[key];
  mkdirSync(path.dirname(projectsFilePath()), { recursive: true });
  writeFileSync(projectsFilePath(), `${JSON.stringify(saved, null, 2)}\n`);
}

/** Turns features on or off for the project at `root`. */
export const setProjectFeatures = (root: string, features: ProjectFeature[], on: boolean) =>
  update(root, (entry) => {
    for (const feature of features) {
      if (on) delete entry[feature];
      else entry[feature] = false;
    }
  });

/**
 * Whether the user chose "Always" for `scope` in this project. `<account>/<machine>` creates
 * that machine, with `ACCOUNT_DEFAULT` for the account's default one. `<account>` alone uploads to and
 * applies files from that account's sandboxes, which approving any of its machines also covers.
 */
export const projectApproves = ({ approvals }: Pick<ProjectSettings, "approvals">, scope: string) =>
  approvals.some((saved) => {
    const creates = scope.includes("/");
    if (saved === ANY_DEFAULT) return !creates || scope.endsWith(`/${ACCOUNT_DEFAULT}`);
    return saved === scope || (!creates && saved.startsWith(`${scope}/`));
  });

const addApproval = (scope: string) => (entry: Saved[string]) => {
  entry.approved = [...new Set([...savedApprovals(entry), scope])];
};

/** Saves "Always" for `scope` (see `projectApproves`) in the project at `root`. */
export const approveProject = (root: string, scope: string) => update(root, addApproval(scope));

/** What the user allowed in every project on this computer. */
export type ComputerSettings = {
  approvals: string[];
  /** Dollars a month for what runs without asking; null for no limit, undefined when never set. */
  monthlyLimit: number | null | undefined;
  /** Agents' tests and checks go to a sandbox when this computer can't take them well. Off unless turned on. */
  auto: boolean;
  /** The scope approved for what `auto` sends, and for nothing else. */
  autoApproved: string | undefined;
};

export function computerSettings(): ComputerSettings {
  const entry = load()[EVERYWHERE] ?? {};
  return {
    approvals: savedApprovals(entry),
    monthlyLimit: entry.monthlyLimit,
    auto: entry.auto === true,
    autoApproved: entry.auto === true ? entry.autoApproved : undefined,
  };
}

/** Saves "Always" for `scope` in every project on this computer. */
export const approveEverywhere = (scope: string) => write(EVERYWHERE, addApproval(scope));

/** Sets the dollars a month for what runs without asking; null for no limit. */
export const setMonthlyLimit = (dollars: number | null) =>
  write(EVERYWHERE, (entry) => {
    entry.monthlyLimit = dollars;
  });

/**
 * Turns sending agents' tests and checks when this computer can't take them well on or off.
 * `approved` is the scope the user allowed for it; turning it off forgets that.
 */
export const setAuto = (on: boolean, approved?: string) =>
  write(EVERYWHERE, (entry) => {
    if (on) {
      entry.auto = true;
      if (approved) entry.autoApproved = approved;
    } else {
      delete entry.auto;
      delete entry.autoApproved;
    }
  });

/** Forgets everything saved for the project at `root`: all on, and asking again. */
export const resetProject = (root: string) =>
  update(root, (entry) => {
    for (const key of Object.keys(entry)) delete entry[key as keyof typeof entry];
  });

const FEATURE_NAMES: Record<ProjectFeature, string> = {
  sandbox: "Sandboxes are",
  cloud: "Moving sessions to the cloud is",
};

/** Throws when `feature` is turned off for the project at `directory`, saying how to turn it on. */
export function assertProjectAllows(directory: string, feature: ProjectFeature) {
  const settings = projectSettings(directory);
  if (!settings[feature])
    throw new Error(
      `${FEATURE_NAMES[feature]} turned off for this project (${settings.root}) on this machine. Run \`gitterm project enable ${feature}\` there to turn it back on.`,
    );
}
