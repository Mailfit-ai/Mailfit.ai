import * as React from "react";
import { useSession } from "../lib/session";
import { useEditionAllows } from "../lib/edition";
import { cn } from "../lib/utils";
import { t } from "../i18n";
import { LEGAL, legalUrl, type LegalPageKey } from "../../../shared/config";

// Links to the landing's legal pages: in English only (the binding version), in a new tab.
// The landing address comes from /api/meta; without it (loading), nothing is shown.

const L = t.legal;

export function useLegalHref() {
  const { meta } = useSession();
  const allows = useEditionAllows();
  // Local edition: the hosted service's terms do not apply.
  return meta && allows("hostedLegalPages") ? (key: LegalPageKey) => legalUrl(meta.landingUrl, key) : null;
}

function LegalLink({ page, className, children }: { page: LegalPageKey; className?: string; children?: React.ReactNode }) {
  const href = useLegalHref();
  if (!href) return <>{children ?? L[page]}</>;
  return (
    <a href={href(page)} hrefLang={LEGAL.hrefLang} target="_blank" rel="noopener noreferrer" className={className} data-testid={`legal-${page}`}>
      {children ?? L[page]}
    </a>
  );
}

const footerLinkClass =
  "rounded-sm text-muted-foreground underline-offset-4 outline-none transition-colors hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring";

// Footer of public pages: the three links, discreet.
export function LegalFooterLinks({ className }: { className?: string }) {
  const allows = useEditionAllows();
  if (!allows("hostedLegalPages")) return null;
  return (
    <nav aria-label={L.title} className={cn("flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs", className)}>
      {LEGAL.pages.map((p) => (
        <LegalLink key={p.key} page={p.key} className={footerLinkClass} />
      ))}
    </nav>
  );
}

// Acceptance line under the sign-up button: "En créant un compte, vous acceptez les {terms} et la {privacy}." (By creating an account, you accept the {terms} and the {privacy}.)
export function SignupConsent({ className, linkClassName }: { className?: string; linkClassName?: string }) {
  const allows = useEditionAllows();
  if (!allows("hostedLegalPages")) return null;
  const parts = L.signupConsent.split(/\{(terms|privacy)\}/);
  return (
    <p className={className} data-testid="signup-consent">
      {parts.map((part, i) =>
        i % 2 === 1 ? <LegalLink key={i} page={part as LegalPageKey} className={linkClassName} /> : <React.Fragment key={i}>{part}</React.Fragment>,
      )}
    </p>
  );
}
