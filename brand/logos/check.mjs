#!/usr/bin/env node
// Security and shape check of the SVG logos. No dependency.
// Usage: node check.mjs [folder]   (default: the folder of this file)
// Refuses: <script>, on* attributes, <foreignObject>, <image> and other elements that load something,
// <style>, any reference (href, xlink:href, url(...)) that is not an internal identifier (#id), DOCTYPE and
// entities, text and fonts, identifiers not prefixed by the brand, a file without viewBox or with a fixed size.
// Also checks that each file listed in manifest.json exists (when the folder contains one).
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
const errors = [];
const files = readdirSync(dir).filter((f) => f.endsWith(".svg"));
if (files.length === 0) errors.push(`${dir} : aucun SVG`);

for (const f of files) {
  const s = readFileSync(join(dir, f), "utf8");
  const brand = basename(f, ".svg").replace(/-dark$/, "");
  const fail = (m) => errors.push(`${f} : ${m}`);
  if (!/^<svg\b/.test(s.trim())) fail("ne commence pas par <svg");
  if (/<!DOCTYPE|<!ENTITY|<\?xml/i.test(s)) fail("prologue XML, DOCTYPE ou entité");
  if (/<script\b/i.test(s)) fail("<script>");
  if (/<foreignObject\b/i.test(s)) fail("<foreignObject>");
  if (/<(image|feImage|use|iframe|object|embed|audio|video|a|style)\b/i.test(s)) fail("élément interdit (image, use, lien, média ou style)");
  if (/\son[a-z]+\s*=/i.test(s)) fail("attribut on*");
  if (/javascript:|data:/i.test(s)) fail("adresse javascript: ou data:");
  if (/@import|@font-face/i.test(s)) fail("@import ou @font-face");
  if (/<text\b|font-family/i.test(s)) fail("texte ou police (un logo doit être vectorisé)");
  for (const m of s.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi)) if (!m[1].startsWith("#")) fail(`référence externe ${m[1]}`);
  for (const m of s.matchAll(/url\(\s*['"]?([^)'"]*)/gi)) if (!m[1].startsWith("#")) fail(`url() externe ${m[1]}`);
  for (const m of s.matchAll(/\sid\s*=\s*["']([^"']*)["']/gi)) if (!m[1].startsWith(`${brand}-`)) fail(`identifiant non préfixé « ${m[1]} » (attendu « ${brand}-… »)`);
  const root = s.match(/^<svg[^>]*>/)?.[0] ?? "";
  if (!/viewBox\s*=/.test(root)) fail("pas de viewBox");
  if (/\s(width|height)\s*=/.test(root)) fail("largeur ou hauteur fixée sur <svg> (l'affichage fixe les dimensions)");
}

const manifestPath = join(dir, "manifest.json");
if (existsSync(manifestPath)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const b of manifest.brands ?? []) {
    for (const k of ["light", "dark"]) {
      const file = b.files?.[k];
      if (file && !files.includes(file)) errors.push(`manifest.json : ${b.id}.files.${k} = ${file} introuvable`);
    }
    if (!/^#[0-9a-f]{6}$/i.test(b.color ?? "")) errors.push(`manifest.json : ${b.id}.color invalide`);
  }
}

if (errors.length) {
  console.error(`Logos : ${errors.length} problème(s)\n- ${errors.join("\n- ")}`);
  process.exit(1);
}
console.log(`Logos : ${files.length} fichiers SVG conformes (${dir})`);
