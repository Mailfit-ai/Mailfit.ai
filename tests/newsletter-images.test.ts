import { afterEach, describe, expect, it } from "vitest";
import zlib from "node:zlib";
import { makeWorld, type World } from "./helpers/world.js";
import { sniffImage } from "../server/media/sniff.js";
import { blocksForCohort, displaySize, renderEmailHtml, renderEmailText } from "../server/render/email.js";
import { EMPTY_BRAND } from "../server/brand/defaults.js";
import { IMAGES } from "../shared/config.js";
import type { AiProvider } from "../server/ai/provider.js";
import type { RenderBlock } from "../shared/types.js";

// Images (real type, dimensions, alt text, public URL, rendering).

let world: World;
afterEach(async () => world?.close());

// Minimal valid PNG of w x h (gray pixels), built by hand.
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((w + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const jpegHeader = (w: number, h: number) =>
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 0, 0, 0]);

describe("reading the real type", () => {
  it("PNG, JPEG, GIF recognized with their dimensions; the rest refused", () => {
    expect(sniffImage(png(30, 20))).toEqual({ mime: "image/png", width: 30, height: 20 });
    expect(sniffImage(jpegHeader(800, 450))).toEqual({ mime: "image/jpeg", width: 800, height: 450 });
    expect(sniffImage(Buffer.from("GIF89a\x10\x00\x08\x00", "latin1"))).toEqual({ mime: "image/gif", width: 16, height: 8 });
    expect(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBeNull();
  });
});

describe("import and public URL", () => {
  it("alt text required in demo mode; image served at an unguessable URL, with nosniff", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@img.example", { name: "Img" });
    const data = png(40, 30).toString("base64");
    const noAlt = await c.post("/api/media", { data });
    expect(noAlt.status).toBe(400);
    expect(noAlt.json.code).toBe("altMissing");
    const img = await c.ok("POST", "/api/media", { data: `data:image/png;base64,${data}`, alt: "Tableau de bord   du mois — vue", usage: "newsletter" });
    expect(img).toMatchObject({ width: 40, height: 30, mime: "image/png", altSource: "user", alt: "Tableau de bord du mois, vue" });
    expect(img.id).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(img.url.endsWith(`${IMAGES.path}/${img.id}`)).toBe(true);
    // Served without a session.
    const pub = await world.app.inject({ method: "GET", url: `${IMAGES.path}/${img.id}` });
    expect(pub.statusCode).toBe(200);
    expect(pub.headers["content-type"]).toBe("image/png");
    expect(String(pub.headers["x-content-type-options"])).toBe("nosniff");
    expect(String(pub.headers["cache-control"])).toContain("immutable");
    expect((await world.app.inject({ method: "GET", url: `${IMAGES.path}/inconnuinconnu` })).statusCode).toBe(404);
  });

  it("disguised type, file too heavy and oversized dimensions refused", async () => {
    world = await makeWorld();
    const c = world.client();
    await c.register("o@refus.example", { name: "Refus" });
    const svg = Buffer.from("<svg onload='x'/>").toString("base64");
    expect((await c.post("/api/media", { data: `data:image/png;base64,${svg}`, alt: "x" })).json.code).toBe("imageType");
    const heavy = Buffer.concat([png(10, 10), Buffer.alloc(IMAGES.maxBytes)]).toString("base64");
    expect((await c.post("/api/media", { data: heavy, alt: "x" })).status).toBe(413);
    expect((await c.post("/api/media", { data: jpegHeader(60000, 60000).toString("base64"), alt: "x" })).json.code).toBe("imageTooLarge");
  });

  it("alt text proposed by the AI when the mode allows it, then editable; isolated per workspace", async () => {
    const seen: any[] = [];
    const ai: AiProvider = {
      mode: "anthropic",
      async generate(req: any) {
        seen.push(req);
        return { alt: "Courbe des ventes en hausse sur trois mois" } as any;
      },
      async chat() {
        return { reply: "", actions: [] };
      },
    };
    world = await makeWorld({ ai });
    const c = world.client();
    await c.register("o@alt.example", { name: "Alt" });
    const img = await c.ok("POST", "/api/media", { data: png(20, 20).toString("base64") });
    expect(img).toMatchObject({ alt: "Courbe des ventes en hausse sur trois mois", altSource: "ai" });
    expect(seen[0].task).toBe("image-alt");
    expect(seen[0].images[0].mime).toBe("image/png");
    expect((await c.patch(`/api/media/${img.id}`, { alt: "  " })).status).toBe(400);
    expect(await c.ok("PATCH", `/api/media/${img.id}`, { alt: "Ventes du trimestre" })).toMatchObject({ alt: "Ventes du trimestre", altSource: "user" });
    const other = world.client();
    await other.register("b@alt.example", { name: "B" });
    expect(await other.ok("GET", "/api/media")).toEqual([]);
    expect((await other.patch(`/api/media/${img.id}`, { alt: "x" })).status).toBe(404);
    expect((await other.del(`/api/media/${img.id}`)).status).toBe(404);
    await c.ok("DELETE", `/api/media/${img.id}`);
    expect((await world.app.inject({ method: "GET", url: `${IMAGES.path}/${img.id}` })).statusCode).toBe(404);
  });
});

describe("rendering in the email", () => {
  const brand = { ...EMPTY_BRAND, brandName: "Atelier Exemple" };
  const image = (extra: object = {}): RenderBlock => ({
    type: "image",
    image: {
      mediaId: "abcdefghijklmnop",
      src: "https://app.exemple.test/api/media/abcdefghijklmnop",
      alt: "Nouvel écran des rapports",
      width: 1200,
      height: 600,
      ...extra,
    },
  });
  const content = (blocks: RenderBlock[]) => ({ subject: "s", preheader: "p", blocks });

  it("explicit dimensions, readable alt text if the image is blocked", () => {
    expect(displaySize(1200, 600)).toEqual({ width: 520, height: 260 });
    const html = renderEmailHtml(content([image()]), brand);
    expect(html).toContain('width="520" height="260"');
    expect(html).toContain('alt="Nouvel écran des rapports"');
    expect(html).toContain(`background-color: ${IMAGES.blockedBg}`);
    expect(html).toContain('name="color-scheme"');
  });

  it("text on top in HTML (never in the image), with an Outlook fallback and a color if the image is blocked", () => {
    const html = renderEmailHtml(
      content([
        image({ overlay: { title: "Bonjour {{ contact.FIRSTNAME }}", text: "Votre bilan est prêt", buttonText: "Voir", buttonUrl: "https://exemple.test" } }),
      ]),
      brand,
    );
    expect(html).toContain("Bonjour {{ contact.FIRSTNAME }}");
    expect(html).toContain("v:fill");
    expect(html).toContain(`bgcolor="${brand.colors.accent}"`);
    const text = renderEmailText(content([image({ overlay: { title: "Titre", text: "Texte" } })]), brand);
    expect(text).toContain("[Nouvel écran des rapports]");
    expect(text).toContain("Titre");
  });

  it("image specific to a version or shared; non-https address set aside", () => {
    const blocks = [image(), image({ cohortId: "c1", mediaId: "zzzzzzzzzzzzzzzz" }), image({ cohortId: "c2" })];
    expect(blocksForCohort(blocks, "c1")).toHaveLength(2);
    expect(blocksForCohort(blocks, "c3")).toHaveLength(1);
    expect(renderEmailHtml(content([image({ src: "javascript:alert(1)" })]), brand)).not.toContain("javascript:");
  });

  it("imported logo: explicit height and alt text", () => {
    const html = renderEmailHtml(content([]), {
      ...brand,
      logoUrl: "https://app.exemple.test/api/media/abcdefghijklmnop",
      logoWidth: 360,
      logoHeight: 120,
      logoAlt: "Atelier Exemple logo",
    });
    expect(html).toContain('alt="Atelier Exemple logo" width="120" height="40"');
  });
});

// The preview reloads our images from the current product URL (HTML rendered elsewhere).
describe("preview: rebased images", () => {
  it("only our images, toward the current public URL", async () => {
    const { rebaseMedia } = await import("../server/media/service.js");
    const html = `<img src="http://127.0.0.1:5311/api/media/a1"><img src="https://app.example/api/media/b2"><img src="https://cdn.example/logo.png"><a href="https://site.example/api/mediatheque">`;
    const out = rebaseMedia(html, "http://127.0.0.1:5451");
    expect(out).toContain(`src="http://127.0.0.1:5451/api/media/a1"`);
    expect(out).toContain(`src="http://127.0.0.1:5451/api/media/b2"`);
    expect(out).toContain(`src="https://cdn.example/logo.png"`);
    expect(out).toContain(`href="https://site.example/api/mediatheque"`);
  });
});
