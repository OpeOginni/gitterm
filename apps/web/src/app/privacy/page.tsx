import type { Metadata } from "next";
import { pageMetadata } from "@/lib/site/metadata";
import { SiteShell } from "@/components/site/site-shell";
import { cn } from "@/lib/utils";

export const metadata: Metadata = pageMetadata({
  title: "Privacy policy · Gitterm",
  description:
    "How GitTerm collects, uses, and protects your data, including cookies, analytics, and authentication.",
  path: "/privacy",
});

const linkClass =
  "text-[#e2c47c] underline decoration-[#e2c47c]/40 underline-offset-4 transition-colors hover:decoration-[#e2c47c]";

const LAST_UPDATED = "May 26, 2026";

export default function PrivacyPage() {
  return (
    <SiteShell>
      <div className="mx-auto w-full max-w-[calc(70ch+3rem)] px-4 pt-[clamp(56px,8vw,96px)] pb-[clamp(64px,9vw,112px)] sm:px-6">
        <header className="border-b border-line pb-8">
          <h1 className="m-0 text-[clamp(2.2rem,5vw,3.4rem)] leading-[1.04] font-display font-semibold tracking-[-0.03em] text-fg">
            Privacy policy
          </h1>
          <p className="mt-4 text-[15px] text-fg-3">Last updated {LAST_UPDATED}</p>
        </header>

        <article className="mt-10 space-y-11 text-[16px] leading-[1.7] text-fg-2 [&_code]:rounded [&_code]:bg-fill-2 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[0.88em] [&_code]:text-fg [&_li]:pl-1">
          <section className="space-y-3">
            <p>
              This Privacy Policy explains what information GitTerm ("GitTerm", "we", "us") collects
              when you use the hosted GitTerm service at gitterm.dev, how we use it, and the choices
              you have. If you self-host GitTerm, this policy does not apply. You are the data
              controller for your own instance.
            </p>
          </section>

          <Section title="1. Who we are">
            <p>
              GitTerm connects coding agents to the cloud providers you choose: sandboxes that an
              agent on your laptop can use, and cloud workspaces that run the agent itself. The
              hosted service is operated by the GitTerm maintainers. You can reach us at{" "}
              <a className={linkClass} href="mailto:help@gitterm.dev">
                help@gitterm.dev
              </a>
              .
            </p>
          </Section>

          <Section title="2. Information we collect">
            <ul className="list-disc space-y-2.5 pl-5 marker:text-fg-4">
              <li>
                <strong className="text-fg">Account data.</strong> When you sign up we receive your
                email address and, if you sign in with GitHub, your GitHub username and avatar. We
                store a hashed identifier so we can recognize you on return visits.
              </li>
              <li>
                <strong className="text-fg">Workspace data.</strong> The Git repositories, files,
                and command history inside your workspaces are stored on infrastructure we operate
                so that we can deliver the service. We treat this content as confidential and only
                access it when required to operate, secure, or debug the service.
              </li>
              <li>
                <strong className="text-fg">Billing data.</strong> If you subscribe to a paid plan,
                payment is processed by our payments provider. We receive a customer identifier and
                subscription status. We do not receive or store your full card details.
              </li>
              <li>
                <strong className="text-fg">Product analytics.</strong> If you consent, we record
                pseudonymous events (such as page views, workspace outcomes, and connection
                requests) so we can understand how the product is used. See section 4.
              </li>
              <li>
                <strong className="text-fg">Logs.</strong> Our servers automatically log requests
                (IP address, user agent, timestamp, request path, status code) for security and
                operational purposes. These logs are retained for a limited period.
              </li>
            </ul>
          </Section>

          <Section title="3. How we use your information">
            <ul className="list-disc space-y-2.5 pl-5 marker:text-fg-4">
              <li>To provide, secure, and operate the GitTerm service.</li>
              <li>To authenticate you and keep your session active across devices.</li>
              <li>To process payments and manage your subscription.</li>
              <li>To communicate service-critical messages (e.g. account, billing, security).</li>
              <li>
                To improve the product through aggregate, pseudonymous usage analytics, but only
                with your consent.
              </li>
              <li>To comply with legal obligations.</li>
            </ul>
            <p>
              We do <strong className="text-fg">not</strong> sell your personal data, and we do not
              run advertising on GitTerm.
            </p>
          </Section>

          <Section title="4. Cookies and similar technologies">
            <p>We use a small number of cookies. They fall into two categories:</p>
            <div className="mt-5 overflow-x-auto">
              <table className="w-full border-collapse text-left text-[15px]">
                <thead className="border-b border-line-2 text-[14px] text-fg-2">
                  <tr>
                    <th className="py-2.5 pr-4 font-medium">Cookie</th>
                    <th className="py-2.5 pr-4 font-medium">Purpose</th>
                    <th className="hidden py-2.5 font-medium sm:table-cell">Category</th>
                  </tr>
                </thead>
                <tbody className="text-fg-2">
                  <Row
                    name="Session cookie"
                    purpose="Keeps you signed in. Set by our authentication system; HTTP-only and secure."
                    category="Necessary"
                  />
                  <Row
                    name="UI preferences"
                    purpose="Remembers small UI state such as sidebar open/closed."
                    category="Necessary"
                  />
                  <Row
                    name="gitterm_consent"
                    purpose="Stores your cookie consent choice for one year."
                    category="Necessary"
                  />
                  <Row
                    name="Analytics cookies"
                    purpose="Set only if you accept analytics. Track pseudonymous product usage."
                    category="Optional"
                  />
                </tbody>
              </table>
            </div>
            <p>
              You can change your choice at any time from{" "}
              <strong className="text-fg">Settings → Privacy</strong> in the dashboard, or by
              clearing the <code>gitterm_consent</code> cookie.
            </p>
          </Section>

          <Section title="5. Analytics">
            <p>
              When enabled, our analytics provider sets cookies and processes pseudonymous usage
              data on our behalf. We have configured it to:
            </p>
            <ul className="list-disc space-y-2.5 pl-5 marker:text-fg-4">
              <li>only create user profiles for signed-in users,</li>
              <li>not auto-capture form inputs or session recordings,</li>
              <li>use an internal user identifier, not your email, for signed-in analytics,</li>
              <li>
                record only the referring site&apos;s domain and allowlisted campaign tags (
                <code>ref</code>, <code>via</code>, and <code>utm_*</code>), while excluding full
                referrer URLs, arbitrary query strings, ad click IDs, repository URLs, prompts,
                code, credentials, and raw errors,
              </li>
              <li>
                report unexpected browser errors only with consent, using redacted messages and
                compiled stack locations; console logs, local variables, and error breadcrumbs are
                not collected,
              </li>
              <li>only run when you have given consent.</li>
            </ul>
            <p>
              If you reject analytics, we do not initialize the analytics SDK and no analytics
              events are sent from your browser.
            </p>
            <p>
              When operational error reporting is enabled by the deployment operator, unexpected
              server errors are reported without user identifiers or request content. These reports
              help diagnose service failures and are separate from optional browser analytics.
            </p>
          </Section>

          <Section title="6. Sharing and processors">
            <p>
              We share data only with vetted processors who help us run GitTerm. These include cloud
              hosting and compute providers, our database and cache providers, our authentication
              system, our payments processor, our email provider, and our analytics provider if you
              consent. Each processor is bound by a data processing agreement and may only use your
              data to provide services to us.
            </p>
            <p>
              We may disclose information if required to do so by law, to protect our rights, or to
              protect the safety of our users.
            </p>
          </Section>

          <Section title="7. Data retention">
            <p>
              Account data is retained while your account is active. If you delete your account from{" "}
              <strong className="text-fg">Settings → Account</strong>, we delete your account
              record, your workspaces, and associated metadata within 30 days, except where
              retention is required for legal, accounting, or fraud-prevention purposes. Server logs
              are retained for a limited operational period.
            </p>
          </Section>

          <Section title="8. International transfers">
            <p>
              Our infrastructure may process data in regions outside your country of residence.
              Where required, we rely on appropriate safeguards (such as Standard Contractual
              Clauses) for international transfers.
            </p>
          </Section>

          <Section title="9. Your rights">
            <p>
              Depending on where you live (e.g. EEA, UK, California), you may have the right to:
            </p>
            <ul className="list-disc space-y-2.5 pl-5 marker:text-fg-4">
              <li>access the personal data we hold about you,</li>
              <li>correct inaccurate data,</li>
              <li>delete your account and associated data,</li>
              <li>object to or restrict certain processing,</li>
              <li>withdraw consent for analytics at any time,</li>
              <li>port your data to another service,</li>
              <li>lodge a complaint with your local data protection authority.</li>
            </ul>
            <p>
              You can exercise most of these rights directly from the dashboard or by emailing{" "}
              <a className={linkClass} href="mailto:help@gitterm.dev">
                help@gitterm.dev
              </a>
              .
            </p>
          </Section>

          <Section title="10. Security">
            <p>
              We use industry-standard measures including TLS in transit, encryption at rest where
              supported, scoped access controls, and regular dependency updates. No system is
              perfectly secure. Please report suspected vulnerabilities to{" "}
              <a className={linkClass} href="mailto:help@gitterm.dev">
                help@gitterm.dev
              </a>
              .
            </p>
          </Section>

          <Section title="11. Children">
            <p>
              GitTerm is not directed to children under 13 (or the equivalent age of digital consent
              in your jurisdiction). We do not knowingly collect personal data from children.
            </p>
          </Section>

          <Section title="12. Changes to this policy">
            <p>
              We may update this policy from time to time. Material changes will be communicated by
              updating the "Last updated" date above and, where appropriate, by a notice in the app.
            </p>
          </Section>

          <Section title="13. Contact">
            <p>
              Questions or requests? Email{" "}
              <a className={linkClass} href="mailto:help@gitterm.dev">
                help@gitterm.dev
              </a>
              .
            </p>
          </Section>
        </article>
      </div>
    </SiteShell>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3.5">
      <h2 className="text-[21px] leading-[1.3] font-medium tracking-[-0.02em] text-fg">{title}</h2>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function Row({
  name,
  purpose,
  category,
}: {
  name: string;
  purpose: string;
  category: "Necessary" | "Optional";
}) {
  const categoryClass = category === "Necessary" ? "text-fg-3" : "text-[#e2c47c]";
  return (
    <tr className="border-b border-line last:border-b-0">
      <td className="w-[38%] py-3.5 pr-4 align-top font-medium text-fg">
        {name}
        <span className={cn("mt-1 block font-normal sm:hidden", categoryClass)}>{category}</span>
      </td>
      <td className="py-3.5 pr-4 align-top text-fg-3">{purpose}</td>
      <td className="hidden py-3.5 align-top sm:table-cell">
        <span className={categoryClass}>{category}</span>
      </td>
    </tr>
  );
}
