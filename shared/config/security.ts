// HTTP security headers.

// Security headers. The interface CSP accepts inline styles and the https images of emails:
// the preview is a sandboxed iframe without scripts whose content inherits this policy.
export const SECURITY = {
  hstsSeconds: 31_536_000,
  referrerPolicy: "strict-origin-when-cross-origin",
  // API responses (JSON): nothing runs or displays inside a frame.
  apiCsp: "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  // Public unsubscribe page: inline styles, brand logo, form posting to itself.
  unsubscribeCsp: "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  interfaceCsp: [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
} as const;

// These headers, for the API as for the interface. HSTS only over HTTPS.
export function securityHeaders(csp: string, https: boolean): Record<string, string> {
  return {
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": SECURITY.referrerPolicy,
    ...(https ? { "Strict-Transport-Security": `max-age=${SECURITY.hstsSeconds}; includeSubDomains` } : {}),
  };
}
