// Copies the logos of the shared library into the site code, then runs the security check again.
// Usage: npm run logos:sync   (library: brand/logos of the repository, or LOGOS_LIBRARY=<folder>)
// Writes web/src/logos/: the SVGs, manifest.json and index.ts (generated: the markup of each logo, its
// width / height ratio, its color). The app only imports index.ts; nothing is loaded over the network.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIBRARY = process.env.LOGOS_LIBRARY || join(ROOT, "brand", "logos");
const TARGET = join(ROOT, "web", "src", "logos");
const check = (dir: string) => execFileSync(process.execPath, [join(LIBRARY, "check.mjs"), dir], { stdio: "inherit" });

// 1. The library must be clean before any copy.
check(LIBRARY);

// 2. Copy (the site folder is replaced entirely: a logo removed from the library disappears here).
rmSync(TARGET, { recursive: true, force: true });
mkdirSync(TARGET, { recursive: true });
const svgs = readdirSync(LIBRARY)
  .filter((f) => f.endsWith(".svg"))
  .sort();
for (const f of [...svgs, "manifest.json"]) copyFileSync(join(LIBRARY, f), join(TARGET, f));

// 3. index.ts: one entry per brand, light variant and, if there is one, dark variant.
type Brand = { id: string; name: string; color: string; files: { light: string; dark: string | null } };
const manifest = JSON.parse(readFileSync(join(TARGET, "manifest.json"), "utf8")) as { brands: Brand[] };
const read = (file: string) => {
  const svg = readFileSync(join(TARGET, file), "utf8").trim();
  const [, , , w, h] = svg.match(/viewBox="([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)"/)!.map(Number);
  return { svg, ratio: Math.round((w / h) * 1000) / 1000 };
};
const entries = manifest.brands.map((b) => {
  const light = read(b.files.light);
  const dark = b.files.dark ? read(b.files.dark).svg : null;
  return `  ${JSON.stringify(b.id)}: { name: ${JSON.stringify(b.name)}, color: ${JSON.stringify(b.color)}, ratio: ${light.ratio}, light: ${JSON.stringify(light.svg)}, dark: ${JSON.stringify(dark)} },`;
});
writeFileSync(
  join(TARGET, "index.ts"),
  `// Généré par \`npm run logos:sync\` depuis la bibliothèque commune (brand/logos) : ne pas modifier à la main.
// Chaque logo : balisage SVG nettoyé et contrôlé, rapport largeur / hauteur, couleur principale de la marque.
// Les identifiants internes commencent par « <id>- » ; BrandLogo les rend uniques à chaque affichage.

export type BrandLogoData = { name: string; color: string; ratio: number; light: string; dark: string | null };

export const BRAND_LOGOS = {
${entries.join("\n")}
} as const satisfies Record<string, BrandLogoData>;

export type BrandLogoId = keyof typeof BRAND_LOGOS;
`,
);

// 4. The check runs again on the site copy.
check(TARGET);
console.log(`Application : ${manifest.brands.length} marques dans web/src/logos/index.ts`);
