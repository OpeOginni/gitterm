/** Longest name a user or caller may give a workspace or sandbox. */
export const WORKSPACE_NAME_MAX = 120;
/** Longest name an agent may set from its activity, so titles stay short in lists. */
const AGENT_ACTIVITY_MAX = 40;
const REPO_SEGMENT_MAX = 48;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f\u200b-\u200d\u202a-\u202e\u2066-\u2069\ufeff]/g;
const TRAILING_PUNCTUATION = /[\s.,:;\-–—]+$/;
const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Drops control characters, collapses whitespace and strips one pair of outer quotes. */
function clean(value: string): string {
  const text = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  const quoted = /^(["'])(.*)\1$/.exec(text);
  return quoted ? quoted[2]!.trim() : text;
}

/** Cuts at a code point, at the last space when one falls past 60% of `max`. */
function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max);
  if (chars[max] !== " ") {
    const space = head.lastIndexOf(" ");
    if (space > max * 0.6) head.length = space;
  }
  return head.join("").trimEnd();
}

/**
 * The short repository name from an HTTPS or SSH clone URL or `owner/repo`
 * (`https://github.com/owner/gitterm.git` → `gitterm`), or null.
 */
export function repositoryName(url: string | null | undefined): string | null {
  const text = url?.trim();
  if (!text) return null;
  let path = text;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      path = new URL(text).pathname;
    } catch {
      return null;
    }
  } else {
    const scp = /^[^@\s/]+@[^:\s/]+:(.+)$/.exec(text);
    if (scp) path = scp[1]!;
  }
  const name =
    path
      .replace(/\/+$/, "")
      .split("/")
      .at(-1)
      ?.replace(/\.git$/i, "") ?? "";
  if (!REPOSITORY_NAME.test(name) || name === "." || name === "..") return null;
  return truncate(name, REPO_SEGMENT_MAX);
}

/** A display name safe to store and show. Throws when nothing printable is left. */
export function sanitizeWorkspaceName(value: string): string {
  const name = truncate(clean(value), WORKSPACE_NAME_MAX);
  if (!name) throw new Error("Name is empty");
  return name;
}

/** A short agent activity such as `Fix login redirect`, or null when nothing is left. */
export function formatAgentActivity(value: string | null | undefined): string | null {
  const text = clean(value ?? "").replace(TRAILING_PUNCTUATION, "");
  return truncate(text, AGENT_ACTIVITY_MAX).replace(TRAILING_PUNCTUATION, "") || null;
}
