import { GITHUB_URL } from "@/lib/site/providers";
import { HOME_DESCRIPTION, SITE_NAME } from "@/lib/site/metadata";
import type { Rate } from "@/lib/site/rates";

const SITE_URL = "https://gitterm.dev";

/** Structured data for search engines and AI crawlers. `<` is escaped so the JSON can't end the tag. */
function JsonLd({ data }: { data: object }) {
  return (
    <script
      type="application/ld+json"
      // eslint-disable-next-line react/no-danger -- JSON, with `<` escaped
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  );
}

const app = {
  "@type": "SoftwareApplication",
  name: SITE_NAME,
  url: SITE_URL,
  description: HOME_DESCRIPTION,
  applicationCategory: "DeveloperApplication",
  operatingSystem: "macOS, Linux, Windows",
  license: "https://opensource.org/licenses/MIT",
  codeRepository: GITHUB_URL,
};

/** The home page: who makes Gitterm and what it is, with its free start. */
export function HomeJsonLd() {
  return (
    <JsonLd
      data={{
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "Organization",
            name: SITE_NAME,
            url: SITE_URL,
            logo: `${SITE_URL}/brand/icon-gold-512.png`,
            sameAs: [GITHUB_URL],
          },
          {
            ...app,
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
              description: "$3 of free credit to start, then prepaid credits billed by the second.",
            },
          },
        ],
      }}
    />
  );
}

/** The pricing page: each machine size as an hourly offer. */
export function PricingJsonLd({ rates }: { rates: Rate[] }) {
  if (!rates.length) return null;
  return (
    <JsonLd
      data={{
        "@context": "https://schema.org",
        ...app,
        offers: rates.map((rate) => ({
          "@type": "Offer",
          name: [
            rate.name,
            rate.vcpus && `${rate.vcpus} vCPU`,
            rate.memoryGb && `${rate.memoryGb} GB`,
          ]
            .filter(Boolean)
            .join(", "),
          priceCurrency: "USD",
          priceSpecification: {
            "@type": "UnitPriceSpecification",
            price: rate.priceMicrosPerHour / 1_000_000,
            priceCurrency: "USD",
            unitText: "hour",
          },
        })),
      }}
    />
  );
}
