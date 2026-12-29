# Contributing to Mailfit

Thank you for your interest. Mailfit is young and maintained by a small team: a short, focused pull request
has the best chance of being merged quickly.

## Before you start

- For a bug, open an issue with the steps to reproduce it, what you expected and what happened.
- For a feature or a large change, open an issue first so that we can agree on the approach.
- For a security problem, do not open an issue: follow [SECURITY.md](SECURITY.md).

## Setting up

Follow the quick start of the [README](README.md): Node.js 26 (`.nvmrc`), `npm ci`, `npm run dev`. The sample
data and the recorded AI replies let you work without any API key.

## Before opening a pull request

Run these, they are what the continuous integration runs:

```sh
npm run typecheck
npm test
npm run check-i18n
npm run build
npm run lint          # errors fail; the rules listed as PENDING in eslint.config.js only warn
npm run format:check  # Prettier; `npx prettier --write .` fixes it
npm run deadcode      # knip: unused files, exports and dependencies
```

## Conventions

- **Values in tables.** Limits, prices, delays, addresses, colors and labels live in one place
  (`shared/config.ts`, `shared/integrations.ts`, `web/src/theme/tokens.css`), never repeated in the code.
- **Texts in dictionaries.** Every interface text goes through `web/src/i18n/` and exists in every language;
  `npm run check-i18n` checks it. Server messages live in `shared/messages.ts` and `shared/i18n/`.
- **One integration per file**, in `server/connectors/platforms/` or `server/connectors/sources/`, declared in
  the registry `shared/integrations.ts`. Say in the pull request whether you tried it on a real account.
- **Workspace isolation.** Database reads and writes of workspace data go through `server/db/scope.ts`.
- **Tests with the change.** A bug fix comes with a test that fails without it.
- **No real data.** Use `@example.com` addresses and invented companies in tests, fixtures and screenshots.
  Never commit `.env`, keys or exports of real contacts.
- **Local servers only on 127.0.0.1.** Never start Vite with `--host`.

## License of contributions

By opening a pull request, you agree that your contribution is licensed under the terms of
[LICENSE.md](LICENSE.md), and that Bridgers SAS, the licensor, may distribute it under these terms.
