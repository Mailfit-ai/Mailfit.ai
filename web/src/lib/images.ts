import { IMAGES } from "../../../shared/config";

// Preparing an image in the browser before upload. Resized to the stored width,
// compressed, converted to PNG or JPEG (WebP and other formats the browser reads are converted).
// A light enough GIF is kept as is (animation preserved).

export class ImagePrepError extends Error {
  constructor(public code: "type" | "tooHeavy" | "tooLarge") {
    super(code);
  }
}

export interface PreparedImage {
  data: string;
  width: number;
  height: number;
  bytes: number;
}

const toBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });

const canvasBlob = (c: HTMLCanvasElement, type: string, quality?: number) => new Promise<Blob | null>((resolve) => c.toBlob((b) => resolve(b), type, quality));

export async function prepareImage(file: File, usage: "logo" | "newsletter"): Promise<PreparedImage> {
  if (file.size > IMAGES.maxSourceBytes) throw new ImagePrepError("tooHeavy");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ImagePrepError("type");
  }
  const { width: w0, height: h0 } = bitmap;
  if (w0 * h0 > IMAGES.maxPixels) throw new ImagePrepError("tooLarge");
  const maxW = usage === "logo" ? IMAGES.logoStoredMaxWidth : IMAGES.storedMaxWidth;
  if (file.type === "image/gif" && file.size <= IMAGES.maxBytes) {
    bitmap.close();
    return { data: await toBase64(file), width: w0, height: h0, bytes: file.size };
  }
  const width = Math.min(w0, maxW);
  const height = Math.max(1, Math.round((h0 * width) / w0));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d")!;
  g.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  // Transparency: PNG (logos); otherwise JPEG, quality lowered until the target weight.
  const transparent = file.type === "image/png" || file.type === "image/webp" || file.type === "image/gif" ? hasAlpha(g, width, height) : false;
  let blob = transparent ? await canvasBlob(canvas, "image/png") : null;
  if (!blob || blob.size > IMAGES.maxBytes) {
    let q: number = IMAGES.jpegQuality;
    blob = await canvasBlob(canvas, "image/jpeg", q);
    while (blob && blob.size > IMAGES.targetBytes && q > 0.5) {
      q -= 0.08;
      blob = await canvasBlob(canvas, "image/jpeg", q);
    }
  }
  if (!blob) throw new ImagePrepError("type");
  if (blob.size > IMAGES.maxBytes) throw new ImagePrepError("tooHeavy");
  return { data: await toBase64(blob), width, height, bytes: blob.size };
}

function hasAlpha(g: CanvasRenderingContext2D, w: number, h: number): boolean {
  const d = g.getImageData(0, 0, w, h).data;
  for (let i = 3; i < d.length; i += 4 * 16) if (d[i] < 250) return true;
  return false;
}

// CSV file: UTF-8 first; if it is not, Windows-1252 (common French Excel export).
export async function readCsvFile(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(buf);
  }
}
