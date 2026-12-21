// Prepares the local installation: creates .env (master key, session secret) if missing.
import fs from "node:fs";
import crypto from "node:crypto";
import { generateMasterKey } from "../server/security/crypto.js";
import { PATHS } from "../shared/config.js";

if (!fs.existsSync(PATHS.envFile)) {
  const lines = [
    "# Created at installation. Never commit this file. Every variable: .env.example.",
    `MASTER_KEY=${generateMasterKey()}`,
    `BETTER_AUTH_SECRET=${crypto.randomBytes(32).toString("base64url")}`,
    "# Edition: self (installed on your own computer or server, the default) or cloud (hosted service).",
    "MAILFIT_EDITION=",
    "# AI: Settings > AI in the app, or these variables. With nothing set: recorded answers (demo).",
    "# Anthropic or OpenRouter API key: the real AI is on as soon as one is filled in (Anthropic first).",
    "ANTHROPIC_API_KEY=",
    "OPENROUTER_API_KEY=",
    "# OpenAI-compatible service (OpenAI, Mistral, Ollama, LM Studio...): base address, key, model.",
    "AI_BASE_URL=",
    "AI_API_KEY=",
    "AI_MODEL=",
    "# AI mode: anthropic | openrouter | openai-compatible | claude-cli | demo. Empty: from what is filled in, else demo.",
    "# claude-cli (this machine's Claude subscription, development only) is never picked on its own.",
    "AI_MODE=",
    "",
  ];
  fs.writeFileSync(PATHS.envFile, lines.join("\n"), { mode: 0o600 });
  console.log(".env created with a new master key.");
}
// Existing installation: adds the session secret if it is missing.
const current = fs.readFileSync(PATHS.envFile, "utf8");
if (!/^BETTER_AUTH_SECRET=.+/m.test(current)) {
  fs.appendFileSync(PATHS.envFile, `${current.endsWith("\n") ? "" : "\n"}BETTER_AUTH_SECRET=${crypto.randomBytes(32).toString("base64url")}\n`);
  console.log("Session secret added to .env.");
}
fs.mkdirSync(PATHS.dataDir, { recursive: true });
