# Logos of the integrated brands

Official color symbols (SVG) of the tools Mailfit connects to. `manifest.json` says where each file comes from and
under which terms it may be used. `npm run logos:sync` copies this folder into `web/src/logos/`, which the interface
imports; nothing is loaded over the network.

Adding a brand:

1. Take the symbol from the publisher's brand or press page, otherwise the SVG favicon of its site, otherwise
   `simple-icons` in the official color. Never a third-party logo site.
2. Download it into an empty folder of the temporary directory, without opening or running it.
3. Clean it so that it passes the checks of `check.mjs` (no script, no external reference, no text or font,
   identifiers prefixed by the brand, a `viewBox` and no fixed size). Name it `<id>.svg`, and `<id>-dark.svg` for
   a variant meant for dark backgrounds.
4. Add its entry to `manifest.json` (exact source, date, color, terms). Never recolor, distort or crop a logo.
5. Check at any time with `node brand/logos/check.mjs`, then run `npm run logos:sync`.
