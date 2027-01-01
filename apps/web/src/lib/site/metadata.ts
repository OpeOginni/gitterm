import type { Metadata } from "next";

export const SITE_NAME = "Gitterm";

/** What the home page, and any page without its own, shows in search results and shared links. */
export const HOME_TITLE = "Gitterm: more computers for your coding agents";
export const HOME_DESCRIPTION =
  "Cloud sandboxes and workspaces for OpenCode, Pi, Codex and Claude Code. Start with $3 free on Gitterm Cloud, or bring your own provider key. Open source.";

/** The social cards, rendered from public/og-card.html (see the comment there). */
const OG_IMAGE = { url: "/og-card/og-card-v8.png", width: 2400, height: 1260 };
/** X draws the link title over the bottom of the card, so its version keeps that band empty. */
const X_IMAGE = "/og-card/og-card-v8-x.png";

/**
 * A public page's title, description, canonical URL and social cards. Next replaces a parent's
 * `openGraph` and `twitter` whole, so every page sets all of them through this, or a shared link
 * shows another page's title and loses its image.
 */
export function pageMetadata({
  title,
  description,
  path,
  alternates,
}: {
  title: string;
  description: string;
  /** The page's path, e.g. "/pricing". */
  path: string;
  /** Other formats of the page, e.g. its markdown. */
  alternates?: NonNullable<Metadata["alternates"]>["types"];
}): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path, ...(alternates ? { types: alternates } : {}) },
    openGraph: {
      title,
      description,
      url: path,
      siteName: SITE_NAME,
      images: [{ ...OG_IMAGE, alt: title }],
      locale: "en_US",
      type: "website",
    },
    twitter: { card: "summary_large_image", title, description, images: [X_IMAGE] },
  };
}
