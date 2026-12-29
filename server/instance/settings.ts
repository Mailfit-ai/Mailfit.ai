import type { Db } from "../db/index.js";
import { decrypt, encrypt } from "../security/crypto.js";

// Settings of the whole installation (self-hosted edition): the AI provider, the public address, the enrichment key.
// One row per setting; plain values as JSON, secrets encrypted with MASTER_KEY like the integration credentials.
// The table is created on first use: the hosted edition never reads it.

export type InstanceSettingKey = "ai" | "publicAddress" | "enrich" | "localFeedback";

interface Row {
  value: string;
  secret: string | null;
  updated_at: string;
}

const ready = new WeakSet<object>();
function ensureTable(db: Db) {
  if (ready.has(db.$client)) return;
  db.$client.exec("CREATE TABLE IF NOT EXISTS instance_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, secret TEXT, updated_at TEXT NOT NULL)");
  ready.add(db.$client);
}

function row(db: Db, key: InstanceSettingKey): Row | undefined {
  ensureTable(db);
  return db.$client.prepare("SELECT value, secret, updated_at FROM instance_settings WHERE key = ?").get(key) as Row | undefined;
}

export function readSetting<T>(db: Db, key: InstanceSettingKey): T | null {
  const r = row(db, key);
  if (!r) return null;
  try {
    return JSON.parse(r.value) as T;
  } catch {
    return null;
  }
}

// The secret of a setting, decrypted. A secret that no longer decrypts (MASTER_KEY changed) reads as empty.
export function readSecret(db: Db, key: InstanceSettingKey, masterKey: string): string {
  const r = row(db, key);
  if (!r?.secret) return "";
  try {
    return decrypt(r.secret, masterKey);
  } catch {
    return "";
  }
}

export function hasSecret(db: Db, key: InstanceSettingKey): boolean {
  return !!row(db, key)?.secret;
}

// secret: undefined keeps the stored one, "" removes it.
export function writeSetting(db: Db, key: InstanceSettingKey, value: unknown, opts: { secret?: string; masterKey: string; now: Date }) {
  ensureTable(db);
  const current = row(db, key);
  const secret = opts.secret === undefined ? (current?.secret ?? null) : opts.secret ? encrypt(opts.secret, opts.masterKey) : null;
  db.$client
    .prepare(
      "INSERT INTO instance_settings (key, value, secret, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at",
    )
    .run(key, JSON.stringify(value), secret, opts.now.toISOString());
}

export function deleteSetting(db: Db, key: InstanceSettingKey) {
  ensureTable(db);
  db.$client.prepare("DELETE FROM instance_settings WHERE key = ?").run(key);
}

// Changes whenever a setting is written: lets a reader keep a value built from the settings until they change.
export function settingStamp(db: Db, key: InstanceSettingKey): string {
  const r = row(db, key);
  return r ? `${r.updated_at}|${r.value}|${r.secret ?? ""}` : "";
}
