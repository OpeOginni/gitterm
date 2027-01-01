import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@gitterm/api/routers/index";
import env, { isBillingEnabled } from "@gitterm/env/web";

export type Rate = inferRouterOutputs<AppRouter>["billing"]["rates"][number];

/**
 * The rate card, fetched on the server so the prices are in the page's HTML for search engines
 * and AI crawlers, which mostly don't run scripts. Cached for ten minutes. Empty when billing is
 * off or the API can't be reached; the browser then loads the rates itself.
 */
export async function getRates(): Promise<Rate[]> {
  if (!isBillingEnabled() || !env.NEXT_PUBLIC_SERVER_URL) return [];
  try {
    const response = await fetch(`${env.NEXT_PUBLIC_SERVER_URL}/trpc/billing.rates`, {
      next: { revalidate: 600 },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { result?: { data?: Rate[] } };
    return body.result?.data ?? [];
  } catch {
    return [];
  }
}
