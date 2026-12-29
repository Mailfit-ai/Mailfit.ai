# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Write to **contact@mailfit.ai** with "Security" in
the subject, and include:

- what an attacker can do, and under which conditions;
- the steps or a minimal proof of concept to reproduce it;
- the commit or version you tested.

You will get an answer within a few working days. We will tell you when a fix is ready and, if you wish, credit
you once it is released. Please give us a reasonable time to fix the issue before any public disclosure.

## Scope

- The code of this repository: the API server, the interface, the connectors, the public API and the MCP server.
- Not in scope: denial of service by sheer volume, reports from automated scanners without a demonstrated impact,
  and vulnerabilities of third-party services (report those to their owners).

## Supported versions

The project is young: only the latest commit of the main branch receives fixes.

## For people running Mailfit

- Keep `.env` private. `MASTER_KEY` encrypts the credentials of every connected tool: losing it makes them
  unreadable, leaking it exposes them.
- The servers listen on 127.0.0.1 by default (`HOST` changes it, for a container). To go online, put an HTTPS reverse
  proxy in front and set `NODE_ENV=production`, `PUBLIC_URL` and `TRUST_PROXY`: `docs/self-hosting.md`.
- Without an email service, password reset links are written to the server's output and to
  `data/product-emails.log`: keep both private.
- Never start the Vite development server with `--host`.
