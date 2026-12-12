/** Privacy-safe entry source: hostnames and short campaign tokens only, never full URLs or paths. */
export interface AcquisitionProperties {
  /** Normalized external referrer host (e.g. "github.com", "toolhunt.eu"), or "direct". */
  referrer_host?: string;
  /** Sanitized `?ref=` / `?via=` tag (e.g. "toolhunt.eu", "producthunt"). */
  ref?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  /** Allowlisted landing route (e.g. "/", "/docs", "/pricing"). */
  landing_path?: string;
  /** Primary source for single-dimension grouping (`utm_source ?? ref ?? referrer_host ?? "direct"`). */
  acquisition_source?: string;
}

/** Deliberate product outcomes, not arbitrary UI clicks. Never add user content here. */
export interface AnalyticsEvents {
  auth_started: { method: "email" | "github" };
  auth_completed: { method: "email" | "github" };
  workspace_create_started: WorkspaceProperties;
  /** API request accepted; provisioning may still be pending. */
  workspace_create_succeeded: WorkspaceProperties & { duration_ms: number };
  workspace_create_failed: WorkspaceProperties & { duration_ms: number; error_code: string };
  /** Observed running in the browser's post-create subscription, not a server-wide SLA. */
  workspace_ready: { provider: string; agent: string; wait_ms: number };
  /** Handoff intent only: never use this as a count of connected agents or completed runs. */
  workspace_connection_requested: {
    provider: string;
    agent: string;
    method: "browser" | "desktop" | "cli" | "editor";
  };
  workspace_restarted: { provider: string; agent: string };
  model_provider_connected: { provider: string; auth_type: "api_key" | "oauth" };
  /** Persisted addition, not necessarily passing its connection test. Excludes edits. */
  integration_added: { integration_type: "github" | "google" | "mcp" | "executor" };
  /** `plan` is the credit pack bought. */
  checkout_started: {
    plan: "credits-10" | "credits-25" | "credits-50";
    source: "pricing" | "pricing_after_login" | "settings_billing";
  };
  /** Browser return only. Payment/revenue must be verified by a billing webhook. */
  checkout_returned: { plan: "credits-10" | "credits-25" | "credits-50" };
  bot_created: { platform: "slack" | "discord" };
  /**
   * Intent only: a copied command is not an install. `setup` is `npx @gitterm/cli@latest setup`,
   * `opencode` the OpenCode plugin; `sandbox` and `cloud` were the two plugins it replaced.
   */
  install_command_copied: { plugin: "setup" | "opencode"; location: "hero" | "cta" };
}

export interface WorkspaceProperties {
  provider: string;
  agent: string;
  persistent: boolean;
  always_on: boolean;
  model_provider_count: number;
  integration_count: number;
}

// Runtime allowlist also prevents accidental content leakage from untyped call sites.
const workspaceKeys = [
  "provider",
  "agent",
  "persistent",
  "always_on",
  "model_provider_count",
  "integration_count",
];
export const EVENT_PROPERTIES: Record<keyof AnalyticsEvents, readonly string[]> = {
  auth_started: ["method"],
  auth_completed: ["method"],
  workspace_create_started: workspaceKeys,
  workspace_create_succeeded: [...workspaceKeys, "duration_ms"],
  workspace_create_failed: [...workspaceKeys, "duration_ms", "error_code"],
  workspace_ready: ["provider", "agent", "wait_ms"],
  workspace_connection_requested: ["provider", "agent", "method"],
  workspace_restarted: ["provider", "agent"],
  model_provider_connected: ["provider", "auth_type"],
  integration_added: ["integration_type"],
  checkout_started: ["plan", "source"],
  checkout_returned: ["plan"],
  bot_created: ["platform"],
  install_command_copied: ["plugin", "location"],
};

/** Routes are allowlisted: unknown paths and resource IDs never reach analytics. */
export function analyticsPath(value: string): string {
  try {
    const path = new URL(value, "https://analytics.invalid").pathname;
    const pathname = path.replace(/\/$/, "") || "/";
    if (/^\/dashboard\/bots\/[^/]+$/.test(pathname) && pathname !== "/dashboard/bots/new") {
      return "/dashboard/bots/:id";
    }
    // Docs are one bucket: which page is read is not a funnel step.
    if (/^\/docs(?:\/|$)/.test(pathname)) return "/docs";
    if (
      /^\/(?:|login|pricing|privacy|terms|self-host|checkout\/success|dashboard|dashboard\/(?:sandboxes|compute|integrations|models|bots|bots\/new|settings(?:\/(?:account|agent-defaults|api|billing|history|privacy|providers|ssh|usage|workspace))?))\/?$/.test(
        pathname,
      )
    ) {
      return pathname.replace(/\/$/, "") || "/";
    }
  } catch {
    // Invalid URLs are not analytics dimensions.
  }
  return "/other";
}

export function analyticsErrorCode(error: unknown): string {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
  // Only transport categories; never send exception messages or provider response bodies.
  return typeof code === "string" &&
    [
      "BAD_REQUEST",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "NOT_FOUND",
      "TIMEOUT",
      "CONFLICT",
      "TOO_MANY_REQUESTS",
      "INTERNAL_SERVER_ERROR",
      "SERVICE_UNAVAILABLE",
    ].includes(code)
    ? code
    : "UNKNOWN";
}

export function eventProperties(event: keyof AnalyticsEvents, data: object) {
  const properties = data as Record<string, unknown>;
  return Object.fromEntries(
    EVENT_PROPERTIES[event].flatMap((key) => {
      const value = properties[key];
      return typeof value === "boolean" ||
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))
        ? [[key, value]]
        : [];
    }),
  );
}

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const CAMPAIGN_TOKEN_RE = /^[a-z0-9][a-z0-9._:+ -]{0,63}$/;
// Reject long opaque tokens (API keys, hashes, JWTs, OAuth codes) that might appear in query params.
const OPAQUE_TOKEN_RE = /^[a-z0-9_-]{32,}$/;

function normalizeHost(raw: string): string | undefined {
  const host = raw
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  if (!host || host.length > 100 || IPV4_RE.test(host) || !HOSTNAME_RE.test(host)) return undefined;
  return host;
}

/** Extract only an external referrer's normalized hostname (never path, query, or same-site hosts). */
export function analyticsReferrerHost(value: unknown, currentHost?: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "$direct" || trimmed.toLowerCase() === "direct") return undefined;
  let host: string | undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
      host = normalizeHost(parsed.hostname);
    } catch {
      return undefined;
    }
  } else if (!/[/?#@:\s]/.test(trimmed)) {
    host = normalizeHost(trimmed);
  }
  if (!host) return undefined;
  if (currentHost) {
    const own = normalizeHost(currentHost);
    if (own && (host === own || host.endsWith(`.${own}`))) return undefined;
  }
  return host;
}

/** Sanitize short campaign/referral tags (`ref`, `utm_*`); reject emails, paths, and token-like strings. */
export function analyticsCampaignValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // Some directories put a full URL in ?ref=https://example.com/listing -> keep only its hostname.
  if (/^https?:\/\//i.test(trimmed)) {
    return analyticsReferrerHost(trimmed);
  }
  if (trimmed.length > 64 || /[/?#@=]/.test(trimmed)) return undefined;
  const normalized = trimmed.toLowerCase().replace(/\s+/g, "-");
  if (!CAMPAIGN_TOKEN_RE.test(normalized)) return undefined;
  if (OPAQUE_TOKEN_RE.test(normalized) && !normalized.includes(".") && !normalized.includes("-")) {
    return undefined;
  }
  return normalized;
}

/** Sanitize a caller-supplied acquisition object down to safe, allowlisted fields. */
export function sanitizeAcquisition(
  value: AcquisitionProperties | null | undefined,
): AcquisitionProperties {
  if (!value) return {};
  const referrer_host =
    value.referrer_host === "direct" ? "direct" : analyticsReferrerHost(value.referrer_host);
  const ref = analyticsCampaignValue(value.ref);
  const utm_source = analyticsCampaignValue(value.utm_source);
  const utm_medium = analyticsCampaignValue(value.utm_medium);
  const utm_campaign = analyticsCampaignValue(value.utm_campaign);
  const utm_content = analyticsCampaignValue(value.utm_content);
  const utm_term = analyticsCampaignValue(value.utm_term);
  const landing_path = value.landing_path ? analyticsPath(value.landing_path) : undefined;
  const explicitSource =
    value.acquisition_source === "direct"
      ? "direct"
      : analyticsCampaignValue(value.acquisition_source);
  const acquisition_source =
    explicitSource ?? utm_source ?? ref ?? referrer_host ?? (landing_path ? "direct" : undefined);

  return Object.fromEntries(
    Object.entries({
      referrer_host,
      ref,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      utm_term,
      landing_path,
      acquisition_source,
    }).filter(([, item]) => item !== undefined),
  ) as AcquisitionProperties;
}

/** Extract privacy-safe first-touch acquisition properties from a landing URL and document.referrer. */
export function extractAcquisition(input: {
  url: string;
  referrer?: string | null;
  currentHost?: string;
}): AcquisitionProperties {
  let landingPath = "/";
  let ref: string | undefined;
  let utm_source: string | undefined;
  let utm_medium: string | undefined;
  let utm_campaign: string | undefined;
  let utm_content: string | undefined;
  let utm_term: string | undefined;
  let currentHost = input.currentHost;

  try {
    const parsed = new URL(input.url, "https://analytics.invalid");
    landingPath = analyticsPath(parsed.pathname);
    if (!currentHost && parsed.hostname !== "analytics.invalid") {
      currentHost = parsed.hostname;
    }
    ref = analyticsCampaignValue(parsed.searchParams.get("ref") ?? parsed.searchParams.get("via"));
    utm_source = analyticsCampaignValue(parsed.searchParams.get("utm_source"));
    utm_medium = analyticsCampaignValue(parsed.searchParams.get("utm_medium"));
    utm_campaign = analyticsCampaignValue(parsed.searchParams.get("utm_campaign"));
    utm_content = analyticsCampaignValue(parsed.searchParams.get("utm_content"));
    utm_term = analyticsCampaignValue(parsed.searchParams.get("utm_term"));
  } catch {
    // Fall back to default landing path.
  }

  const referrer_host = analyticsReferrerHost(input.referrer, currentHost) ?? "direct";
  const acquisition_source = utm_source ?? ref ?? referrer_host;

  return sanitizeAcquisition({
    referrer_host,
    ref,
    utm_source,
    utm_medium,
    utm_campaign,
    utm_content,
    utm_term,
    landing_path: landingPath,
    acquisition_source,
  });
}

/** Build PostHog `$set_once` initial person properties from sanitized acquisition data. */
export function acquisitionPersonProperties(
  acquisition: AcquisitionProperties | null | undefined,
): Record<string, string> {
  const safe = sanitizeAcquisition(acquisition);
  const props: Record<string, string> = {};
  if (safe.acquisition_source) props.initial_acquisition_source = safe.acquisition_source;
  if (safe.referrer_host) {
    props.initial_referrer_host = safe.referrer_host;
    props.$initial_referring_domain =
      safe.referrer_host === "direct" ? "$direct" : safe.referrer_host;
  }
  if (safe.ref) props.initial_ref = safe.ref;
  if (safe.landing_path) props.initial_landing_path = safe.landing_path;
  if (safe.utm_source) props.$initial_utm_source = safe.utm_source;
  if (safe.utm_medium) props.$initial_utm_medium = safe.utm_medium;
  if (safe.utm_campaign) props.$initial_utm_campaign = safe.utm_campaign;
  if (safe.utm_content) props.$initial_utm_content = safe.utm_content;
  if (safe.utm_term) props.$initial_utm_term = safe.utm_term;
  return props;
}

/** Build PostHog event properties for `$pageview` from sanitized acquisition data. */
export function acquisitionEventProperties(
  acquisition: AcquisitionProperties | null | undefined,
  mode: "pageview" | "funnel" = "pageview",
): Record<string, string> {
  const safe = sanitizeAcquisition(acquisition);
  const props: Record<string, string> = {};
  if (safe.acquisition_source) props.acquisition_source = safe.acquisition_source;
  if (safe.referrer_host) {
    props.referrer_host = safe.referrer_host;
    if (mode === "pageview") {
      props.$referring_domain = safe.referrer_host === "direct" ? "$direct" : safe.referrer_host;
    }
  }
  if (safe.ref) props.ref = safe.ref;
  if (safe.utm_source) props.utm_source = safe.utm_source;
  if (safe.utm_medium) props.utm_medium = safe.utm_medium;
  if (safe.utm_campaign) props.utm_campaign = safe.utm_campaign;
  if (mode === "pageview") {
    if (safe.utm_content) props.utm_content = safe.utm_content;
    if (safe.utm_term) props.utm_term = safe.utm_term;
    if (safe.landing_path) props.landing_path = safe.landing_path;
  }
  return props;
}

const SAFE_CAMPAIGN_KEYS = new Set([
  "ref",
  "initial_ref",
  "acquisition_source",
  "initial_acquisition_source",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "$initial_utm_source",
  "$initial_utm_medium",
  "$initial_utm_campaign",
  "$initial_utm_content",
  "$initial_utm_term",
]);

const SAFE_REFERRER_HOST_KEYS = new Set([
  "$referring_domain",
  "$initial_referring_domain",
  "referrer_host",
  "initial_referrer_host",
]);

/** Sanitize automatic SDK metadata too, including initial person properties. */
export function sanitizeAnalyticsProperties(
  properties: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(properties).flatMap(([key, value]) => {
      if (/title|search|hash|gclid|fbclid|msclkid|dclid|wbraid|gbraid/i.test(key)) return [];
      if ((key === "$set" || key === "$set_once") && value && typeof value === "object") {
        return [[key, sanitizeAnalyticsProperties(value as Record<string, unknown>)]];
      }
      if (SAFE_REFERRER_HOST_KEYS.has(key)) {
        if (value === "$direct" || value === "direct") {
          return [[key, key.startsWith("$") ? "$direct" : "direct"]];
        }
        const host = analyticsReferrerHost(value);
        return host ? [[key, host]] : [];
      }
      if (SAFE_CAMPAIGN_KEYS.has(key)) {
        const token = analyticsCampaignValue(value);
        return token ? [[key, token]] : [];
      }
      if (key === "landing_path" || key === "initial_landing_path") {
        return typeof value === "string" ? [[key, analyticsPath(value)]] : [];
      }
      if (/referr|utm_/i.test(key)) return []; // Full referrer URLs and unknown UTM keys are never sent.
      if (/url|pathname/i.test(key) && typeof value === "string") {
        return [[key, analyticsPath(value)]];
      }
      return [[key, value]];
    }),
  );
}
