import fs from "node:fs";
import path from "node:path";

// Image storage behind a single interface. The rest of the code only knows `put`, `get`, `remove`:
// changing the storage = writing another driver, nothing else.
//
// Key: `<workspace>/<random identifier>` (IMAGES.idBytes bytes). The public address
// `${PUBLIC_URL}${IMAGES.path}/<identifier>` is stable (an edited image = a new image) and impossible
// to guess; it is served by the public route GET /api/media/:id, with the type checked and nosniff.
export interface MediaStorage {
  kind: "local" | "memory" | "s3";
  put(key: string, data: Buffer, mime: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  remove(key: string): Promise<void>;
}

const SAFE_KEY = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/;
function checkKey(key: string) {
  if (!SAFE_KEY.test(key)) throw new Error("Clé de stockage invalide");
}

// Development: files under a local folder (data/media by default, MEDIA_DIR for a throwaway database).
export function localStorage(dir: string): MediaStorage {
  const file = (key: string) => {
    checkKey(key);
    return path.join(dir, key);
  };
  return {
    kind: "local",
    async put(key, data) {
      const f = file(key);
      await fs.promises.mkdir(path.dirname(f), { recursive: true });
      await fs.promises.writeFile(f, data, { flag: "wx" });
    },
    async get(key) {
      try {
        return await fs.promises.readFile(file(key));
      } catch {
        return null;
      }
    },
    async remove(key) {
      await fs.promises.unlink(file(key)).catch(() => {});
    },
  };
}

// Tests: in memory.
export function memoryStorage(): MediaStorage {
  const files = new Map<string, Buffer>();
  return {
    kind: "memory",
    async put(key, data) {
      checkKey(key);
      files.set(key, Buffer.from(data));
    },
    async get(key) {
      return files.get(key) ?? null;
    },
    async remove(key) {
      files.delete(key);
    },
  };
}

// Production (described, not wired): S3 or compatible driver (R2, Scaleway, OVH).
//   put    : PutObject { Bucket, Key: key, Body: data, ContentType: mime, CacheControl: "public, max-age=<IMAGES.cacheSeconds>, immutable" }
//   get    : GetObject (NoSuchKey => null), or better: serve directly from the bucket's CDN
//            (public address = MEDIA_PUBLIC_URL + key) and stop going through the API;
//   remove : DeleteObject.
// Minimal IAM rights: s3:PutObject, s3:GetObject, s3:DeleteObject on arn:aws:s3:::<bucket>/*.
// Bucket private for writing, public reading per object or through CloudFront (OAC). Planned variables:
// MEDIA_DRIVER=s3, MEDIA_BUCKET, MEDIA_REGION, MEDIA_PUBLIC_URL.
