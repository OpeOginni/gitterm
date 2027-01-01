import path from "node:path";
import type { NextConfig } from "next";
import { withPostHogConfig } from "@posthog/nextjs-config";

// Set by apps/web/Dockerfile. Emits a self-contained server (.next/standalone) so
// the image ships only traced runtime dependencies instead of the whole monorepo
// node_modules. Kept opt-in because moving the tracing root also moves Turbopack's
// root, which breaks Tailwind's `@import "tailwindcss"` resolution in `next dev`
// (vercel/next.js#98023).
const standalone = process.env.NEXT_STANDALONE === "1";
const analyticsConfigured =
  !!process.env.NEXT_PUBLIC_POSTHOG_KEY && !!process.env.NEXT_PUBLIC_POSTHOG_HOST;
const analyticsNoop = "@gitterm/analytics/noop";

const nextConfig: NextConfig = {
  ...(standalone
    ? { output: "standalone", outputFileTracingRoot: path.join(__dirname, "../../") }
    : {}),
  typedRoutes: true,
  reactCompiler: true,
  // Self-hosted builds without analytics configuration omit the SDK entirely,
  // rather than merely hiding it behind a lazy chunk. Configured builds still
  // download that chunk only after consent. Public env changes require a rebuild.
  turbopack: {
    resolveAlias: analyticsConfigured ? {} : { "@gitterm/analytics/adapter": analyticsNoop },
  },
  webpack(config) {
    if (!analyticsConfigured) {
      config.resolve.alias["@gitterm/analytics/adapter$"] = analyticsNoop;
    }
    return config;
  },
  typescript: {
    // CI type-checks (`bun run check-types`). The Docker build skips it: Next's checker
    // alone needs more memory than a small self-hosting machine has.
    ignoreBuildErrors: standalone,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "github.com",
        port: "",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "avatars.githubusercontent.com",
        port: "",
        pathname: "/**",
      },
    ],
  },
  async redirects() {
    // @gitterm/opencode replaced the sandbox and cloud plugins, and their two reference pages.
    // Plans and billing moved from Account to the Gitterm Cloud section.
    return [
      ["/docs/reference/sandbox-plugin", "/docs/reference/opencode-plugin"],
      ["/docs/reference/cloud-plugin", "/docs/reference/opencode-plugin"],
      ["/docs/account/plans-and-billing", "/docs/cloud/plans-and-billing"],
    ].flatMap(([source, destination]) => [
      { source, destination, permanent: true },
      { source: `${source}.md`, destination: `${destination}.md`, permanent: true },
    ]);
  },
  async headers() {
    return [
      { source: "/docs/:path*", headers: [{ key: "Vary", value: "Accept" }] },
      {
        source: "/:file(.+\\.(?:svg|png|ico|webp))",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
    ];
  },
  async rewrites() {
    // Agents that ask for markdown (Accept: text/markdown) get the page's markdown at its normal URL
    const wantsMarkdown = [{ type: "header" as const, key: "accept", value: ".*text/markdown.*" }];
    return {
      beforeFiles: [
        // Slugs have no dots, so /docs/<slug>.md still goes to its own rewrite below
        {
          source: "/docs/:a([^./]+)/:b([^./]+)",
          has: wantsMarkdown,
          destination: "/docs/raw/:a/:b",
        },
        { source: "/docs/:a([^./]+)", has: wantsMarkdown, destination: "/docs/raw/:a" },
      ],
      afterFiles: [
        // Raw markdown for docs pages (/docs/<slug>.md), served by app/docs/raw.
        { source: "/docs/:a.md", destination: "/docs/raw/:a" },
        { source: "/docs/:a/:b.md", destination: "/docs/raw/:a/:b" },
        { source: "/favicon.ico", destination: "/favicon_io/favicon.ico" },
        {
          source: "/favicon-16x16.png",
          destination: "/favicon_io/favicon-16x16.png",
        },
        {
          source: "/favicon-32x32.png",
          destination: "/favicon_io/favicon-32x32.png",
        },
        {
          source: "/apple-touch-icon.png",
          destination: "/favicon_io/apple-touch-icon.png",
        },
        {
          source: "/android-chrome-192x192.png",
          destination: "/favicon_io/android-chrome-192x192.png",
        },
        {
          source: "/android-chrome-512x512.png",
          destination: "/favicon_io/android-chrome-512x512.png",
        },
        {
          source: "/site.webmanifest",
          destination: "/favicon_io/site.webmanifest",
        },
      ],
    };
  },
};

// Upload only the exact build being deployed, with CI secrets (never NEXT_PUBLIC).
// Unconfigured/self-hosted builds do not generate or upload browser source maps.
const uploadSourceMaps =
  analyticsConfigured && !!process.env.POSTHOG_API_KEY && !!process.env.POSTHOG_PROJECT_ID;

export default uploadSourceMaps
  ? withPostHogConfig(nextConfig, {
      personalApiKey: process.env.POSTHOG_API_KEY!,
      projectId: process.env.POSTHOG_PROJECT_ID!,
      host: process.env.POSTHOG_API_HOST ?? "https://eu.posthog.com",
      sourcemaps: {
        enabled: true,
        releaseName: "gitterm-web",
        releaseVersion: process.env.POSTHOG_RELEASE_VERSION ?? process.env.RAILWAY_GIT_COMMIT_SHA,
        deleteAfterUpload: true,
      },
    })
  : nextConfig;
