/**
 * Web Environment Configuration
 *
 * Usage:
 *   import env from '@gitterm/env/web';
 */

/** One of `values`. The Docker build's `__NAME__` placeholder, filled in at start, counts as unset. */
function oneOf<const T extends string>(name: string, value: string | undefined, values: T[]): T {
  if (value === undefined || value === `__${name}__`) return values[0]!;
  if (!values.includes(value as T))
    throw new Error(`${name} must be ${values.join(" or ")}, not "${value}"`);
  return value as T;
}

const flag = (value: string | undefined, unset: boolean) =>
  value === undefined ? unset : value === "true";

type Raw = Partial<
  Record<
    | "NEXT_PUBLIC_DEPLOYMENT_MODE"
    | "NEXT_PUBLIC_ENABLE_BILLING"
    | "NEXT_PUBLIC_ENABLE_EMAIL_AUTH"
    | "NEXT_PUBLIC_ENABLE_GITHUB_AUTH"
    | "NEXT_PUBLIC_BASE_DOMAIN"
    | "NEXT_PUBLIC_ROUTING_MODE"
    | "NEXT_PUBLIC_SERVER_URL"
    | "NEXT_PUBLIC_AUTH_URL"
    | "NEXT_PUBLIC_LISTENER_URL"
    | "NEXT_PUBLIC_WEB3FORMS_ACCESS_KEY"
    | "NEXT_PUBLIC_POSTHOG_KEY"
    | "NEXT_PUBLIC_POSTHOG_HOST",
    string
  >
>;

/** By hand rather than with zod, which every page of the site would have to download. */
export function parseWebEnv(raw: Raw) {
  return {
    ...raw,
    // Self-hosted auth is fixed to email; managed deployments can use the flags below.
    NEXT_PUBLIC_DEPLOYMENT_MODE: oneOf(
      "NEXT_PUBLIC_DEPLOYMENT_MODE",
      raw.NEXT_PUBLIC_DEPLOYMENT_MODE,
      ["self-hosted", "managed"],
    ),
    NEXT_PUBLIC_ROUTING_MODE: oneOf("NEXT_PUBLIC_ROUTING_MODE", raw.NEXT_PUBLIC_ROUTING_MODE, [
      "path",
      "subdomain",
    ]),
    NEXT_PUBLIC_ENABLE_BILLING: flag(raw.NEXT_PUBLIC_ENABLE_BILLING, false),
    NEXT_PUBLIC_ENABLE_EMAIL_AUTH: flag(raw.NEXT_PUBLIC_ENABLE_EMAIL_AUTH, false),
    NEXT_PUBLIC_ENABLE_GITHUB_AUTH: flag(raw.NEXT_PUBLIC_ENABLE_GITHUB_AUTH, true),
    NEXT_PUBLIC_BASE_DOMAIN: raw.NEXT_PUBLIC_BASE_DOMAIN ?? "gitterm.dev",
  };
}

export type WebEnv = ReturnType<typeof parseWebEnv>;

// IMPORTANT (Next.js):
// In the browser bundle, Next only inlines env vars when accessed directly via
// `process.env.NEXT_PUBLIC_*`. Iterating/reading the whole `process.env` object
// will not include these keys. Build an explicit env object so values are inlined.
const env = parseWebEnv({
  NEXT_PUBLIC_DEPLOYMENT_MODE: process.env.NEXT_PUBLIC_DEPLOYMENT_MODE,
  NEXT_PUBLIC_ENABLE_BILLING: process.env.NEXT_PUBLIC_ENABLE_BILLING,
  NEXT_PUBLIC_ENABLE_EMAIL_AUTH: process.env.NEXT_PUBLIC_ENABLE_EMAIL_AUTH,
  NEXT_PUBLIC_ENABLE_GITHUB_AUTH: process.env.NEXT_PUBLIC_ENABLE_GITHUB_AUTH,
  NEXT_PUBLIC_BASE_DOMAIN: process.env.NEXT_PUBLIC_BASE_DOMAIN,
  NEXT_PUBLIC_ROUTING_MODE: process.env.NEXT_PUBLIC_ROUTING_MODE,
  NEXT_PUBLIC_SERVER_URL: process.env.NEXT_PUBLIC_SERVER_URL,
  NEXT_PUBLIC_AUTH_URL: process.env.NEXT_PUBLIC_AUTH_URL,
  NEXT_PUBLIC_LISTENER_URL: process.env.NEXT_PUBLIC_LISTENER_URL,
  NEXT_PUBLIC_WEB3FORMS_ACCESS_KEY: process.env.NEXT_PUBLIC_WEB3FORMS_ACCESS_KEY,
  NEXT_PUBLIC_POSTHOG_KEY: process.env.NEXT_PUBLIC_POSTHOG_KEY,
  NEXT_PUBLIC_POSTHOG_HOST: process.env.NEXT_PUBLIC_POSTHOG_HOST,
});
export default env;

export const isBillingEnabled = () => env.NEXT_PUBLIC_ENABLE_BILLING;
/** Self-hosted deployments serve only the app: no landing page, marketing pages or docs. */
export const isSelfHosted = () => env.NEXT_PUBLIC_DEPLOYMENT_MODE === "self-hosted";
export const isEmailAuthEnabled = (config: WebEnv = env) =>
  config.NEXT_PUBLIC_DEPLOYMENT_MODE === "self-hosted" || config.NEXT_PUBLIC_ENABLE_EMAIL_AUTH;
export const isGitHubAuthEnabled = (config: WebEnv = env) =>
  config.NEXT_PUBLIC_DEPLOYMENT_MODE === "managed" && config.NEXT_PUBLIC_ENABLE_GITHUB_AUTH;
