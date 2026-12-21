import crypto from "node:crypto";

// SHA-256 of a text, in hexadecimal (stored instead of a secret, a token or a personal value).
export const sha256Hex = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");
