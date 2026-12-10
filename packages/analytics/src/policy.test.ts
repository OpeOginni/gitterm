import { describe, expect, test } from "bun:test";
import {
  acquisitionEventProperties,
  acquisitionPersonProperties,
  analyticsCampaignValue,
  analyticsErrorCode,
  analyticsPath,
  analyticsReferrerHost,
  eventProperties,
  extractAcquisition,
  sanitizeAnalyticsProperties,
} from "./policy";

describe("analytics privacy policy", () => {
  test.each([
    ["/", "/"],
    ["https://site.example/login?redirect=secret#token", "/login"],
    ["/dashboard/settings/billing/", "/dashboard/settings/billing"],
    ["/dashboard/bots/new", "/dashboard/bots/new"],
    ["/dashboard/bots/new/", "/dashboard/bots/new"],
    ["/dashboard/bots/private-name", "/dashboard/bots/:id"],
    ["/dashboard/sandboxes", "/dashboard/sandboxes"],
    ["/docs", "/docs"],
    ["/docs/workspaces/connect", "/docs"],
    ["/docsx", "/other"],
    ["/admin/users/private-id", "/other"],
    ["/unknown/private-repository", "/other"],
  ])("sanitizes %s", (input, expected) => expect(analyticsPath(input)).toBe(expected));

  test("extracts host-only external referrers and ignores same-site or private values", () => {
    expect(
      analyticsReferrerHost("https://www.toolhunt.eu/tools/gitterm?token=secret", "gitterm.dev"),
    ).toBe("toolhunt.eu");
    expect(analyticsReferrerHost("https://github.com/private/repo?code=123", "gitterm.dev")).toBe(
      "github.com",
    );
    expect(analyticsReferrerHost("https://gitterm.dev/docs/introduction", "gitterm.dev")).toBe(
      undefined,
    );
    expect(analyticsReferrerHost("https://abc123.gitterm.dev/", "gitterm.dev")).toBe(undefined);
    expect(analyticsReferrerHost("http://127.0.0.1:3000/secret", "gitterm.dev")).toBe(undefined);
    expect(analyticsReferrerHost("javascript:alert(1)", "gitterm.dev")).toBe(undefined);
  });

  test("sanitizes campaign tags and rejects emails, paths, and opaque tokens", () => {
    expect(analyticsCampaignValue("toolhunt.eu")).toBe("toolhunt.eu");
    expect(analyticsCampaignValue("Product Hunt")).toBe("product-hunt");
    expect(analyticsCampaignValue("https://www.toolhunt.eu/listing/gitterm?x=1")).toBe(
      "toolhunt.eu",
    );
    expect(analyticsCampaignValue("user@example.com")).toBe(undefined);
    expect(analyticsCampaignValue("/private/repo")).toBe(undefined);
    expect(analyticsCampaignValue("a1b2c3d4e5f678901234567890abcdef1234")).toBe(undefined);
  });

  test("extracts first-touch acquisition from ?ref=, utm_*, and document.referrer", () => {
    expect(
      extractAcquisition({
        url: "https://gitterm.dev/?ref=toolhunt.eu&token=secret",
        referrer: "https://www.toolhunt.eu/tools/gitterm",
        currentHost: "gitterm.dev",
      }),
    ).toEqual({
      referrer_host: "toolhunt.eu",
      ref: "toolhunt.eu",
      landing_path: "/",
      acquisition_source: "toolhunt.eu",
    });

    expect(
      extractAcquisition({
        url: "https://gitterm.dev/pricing?utm_source=hacker_news&utm_medium=social&utm_campaign=launch-2026&gclid=abc123",
        referrer: "https://news.ycombinator.com/item?id=12345",
        currentHost: "gitterm.dev",
      }),
    ).toEqual({
      referrer_host: "news.ycombinator.com",
      utm_source: "hacker_news",
      utm_medium: "social",
      utm_campaign: "launch-2026",
      landing_path: "/pricing",
      acquisition_source: "hacker_news",
    });

    expect(
      extractAcquisition({
        url: "https://gitterm.dev/docs/quickstart",
        referrer: "",
        currentHost: "gitterm.dev",
      }),
    ).toEqual({
      referrer_host: "direct",
      landing_path: "/docs",
      acquisition_source: "direct",
    });
  });

  test("builds safe PostHog event and person properties from acquisition", () => {
    const acquisition = extractAcquisition({
      url: "https://gitterm.dev/?ref=toolhunt.eu&utm_medium=directory",
      referrer: "https://toolhunt.eu/item/gitterm",
      currentHost: "gitterm.dev",
    });
    expect(acquisitionEventProperties(acquisition, "pageview")).toEqual({
      acquisition_source: "toolhunt.eu",
      referrer_host: "toolhunt.eu",
      $referring_domain: "toolhunt.eu",
      ref: "toolhunt.eu",
      utm_medium: "directory",
      landing_path: "/",
    });
    expect(acquisitionPersonProperties(acquisition)).toEqual({
      initial_acquisition_source: "toolhunt.eu",
      initial_referrer_host: "toolhunt.eu",
      $initial_referring_domain: "toolhunt.eu",
      initial_ref: "toolhunt.eu",
      initial_landing_path: "/",
      $initial_utm_medium: "directory",
    });
  });

  test("sanitizes initial and current SDK metadata, keeping safe host/UTM while stripping secrets", () => {
    expect(
      sanitizeAnalyticsProperties({
        $current_url: "https://site.example/login?token=secret",
        $pathname: "/dashboard/bots/private-id",
        $referrer: "https://github.com/private/repo?code=secret",
        $referring_domain: "https://www.github.com/private/repo?code=secret",
        $title: "Private repository",
        $browser: "Firefox",
        gclid: "click-id",
        fbclid: "fb-id",
        utm_source: "toolhunt.eu",
        utm_campaign: "user@example.com",
        $set_once: {
          $initial_current_url: "https://site.example/?token=secret",
          $initial_referrer: "private",
          $initial_referring_domain: "https://toolhunt.eu/item/1",
          $initial_utm_source: "toolhunt.eu",
          $initial_utm_term: "/private/path",
        },
      }),
    ).toEqual({
      $current_url: "/login",
      $pathname: "/dashboard/bots/:id",
      $referring_domain: "github.com",
      $browser: "Firefox",
      utm_source: "toolhunt.eu",
      $set_once: {
        $initial_current_url: "/",
        $initial_referring_domain: "toolhunt.eu",
        $initial_utm_source: "toolhunt.eu",
      },
    });
  });

  test("never sends raw error messages or arbitrary codes", () => {
    expect(analyticsErrorCode({ data: { code: "FORBIDDEN" }, message: "secret" })).toBe(
      "FORBIDDEN",
    );
    expect(analyticsErrorCode(new Error("secret API key"))).toBe("UNKNOWN");
    expect(analyticsErrorCode({ data: { code: "secret" } })).toBe("UNKNOWN");
    expect(analyticsErrorCode(null)).toBe("UNKNOWN");
  });

  test("rejects content, non-scalar properties, and invalid durations", () => {
    expect(
      eventProperties("workspace_create_failed", {
        duration_ms: Infinity,
        error_code: "TIMEOUT",
        prompt: "secret",
        repo: "private",
      }),
    ).toEqual({ error_code: "TIMEOUT" });
    expect(
      eventProperties("integration_added", {
        integration_type: "mcp",
        headers: { Authorization: "secret" },
      }),
    ).toEqual({ integration_type: "mcp" });
  });
});
