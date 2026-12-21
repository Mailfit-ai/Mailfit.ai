// Reading the OpenAI chat format, shared by the OpenRouter and the OpenAI-compatible providers.

// Text of a message: a string, or the text parts of a list of parts.
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p: any) => (p?.type === "text" ? String(p.text ?? "") : "")).join("");
  return "";
}

// Arguments of a tool call: JSON text (parsed when it can be), or already an object.
export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return raw;
  }
}
