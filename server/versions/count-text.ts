// The displayed number of versions comes from a single source, the computation (groups that are really filled, "Tous les
// autres" (everyone else) included). A sentence from the AI or from the demo answers never repeats it: otherwise it
// contradicts the label as soon as the group sizes change ("4 versions" next to "Par usage : 3 versions").

const WORDS = "une?|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
const COUNT = `(?:\\d+|${WORDS})\\s+(?:versions?|groupes?)`;

export function withoutVersionCount(text: string | null | undefined): string {
  let s = String(text ?? "").trim();
  if (!s) return s;
  // "Je vous propose 5 versions : …", "Cinq versions : …", "Six versions, …"
  s = s.replace(new RegExp(`^(?:je vous (?:en )?propose\\s+|i suggest\\s+)?${COUNT}\\s*[:,.]\\s*`, "i"), "");
  // "Par usage du produit : 3 versions. …", "Par ancienneté : 2 versions, mais …"
  s = s.replace(new RegExp(`\\s*:\\s*${COUNT}\\s*([.,;])\\s*`, "i"), (_m, p: string) => (p === "." ? ". " : ", "));
  // "… donnerait 3 versions …": the number alone disappears.
  s = s.replace(new RegExp(`\\s*\\(?${COUNT}\\)?`, "gi"), "");
  s = s
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/^[,.;:\s]+/, "")
    .trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}
