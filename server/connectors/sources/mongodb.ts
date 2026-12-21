import { MongoClient } from "mongodb";
import { SOURCE_LIMITS } from "../../../shared/config.js";
import { SOURCE_ERRORS } from "../../../shared/messages.js";
import type { AttrValue } from "../../../shared/types.js";
import { normalizeEmail } from "../../cohorts/profiles.js";
import { ConnectorError, type Config, type ConnectorDeps, type Discovery, type SourceConnector, type SourceRecord } from "../types.js";
import { parseMapping } from "./stripe.js";
import { assertPublicHost, safeLookup } from "../../security/hosts.js";

// MongoDB in READ ONLY mode (docs.mongodb.com, read on 21/12/2026):
// - no write is possible in this code; on top of that, the user must have only read permissions
//   on the database (connectionStatus with showPrivileges): a user who can write is refused;
// - read by pages sorted on _id (index always present), each page bounded by limit and maxTimeMS,
//   the whole bounded by maxDocs: never a full scan of a large collection in one query; if the
//   bound is reached, the sync says so;
// - the client chooses the collection and the fields (projection): nothing else is read;
// - explicit timeouts (server selection, connection, socket, maxTimeMS).
const L = SOURCE_LIMITS.mongodb;
// The address is entered by the client: never the server's internal network (loopback, private networks,
// metadata), never an option that reads a file on the server, goes through a proxy or uses its credentials.
// Errors are generic: they do not say whether a port is open or closed.

const GENERIC = "MongoDB : connexion impossible. Vérifiez l'adresse, l'identifiant, le mot de passe et la base.";
const FORBIDDEN_OPTIONS = [
  "proxyhost",
  "proxyport",
  "proxyusername",
  "proxypassword",
  "tlscafile",
  "tlscertificatekeyfile",
  "tlscertificatekeyfilepassword",
  "tlscrlfile",
  "authmechanismproperties",
];
const ALLOWED_AUTH = ["scram-sha-1", "scram-sha-256", "default"];

// Hosts of a mongodb:// or mongodb+srv:// address.
function mongoHosts(uri: string): { srv: boolean; hosts: string[]; options: URLSearchParams } {
  const m = uri.trim().match(/^(mongodb(?:\+srv)?):\/\/([^/?#]*)(?:\/[^?#]*)?(?:\?([^#]*))?$/i);
  if (!m) throw new ConnectorError(GENERIC);
  const authority = m[2].slice(m[2].lastIndexOf("@") + 1);
  const hosts = authority
    .split(",")
    .map((h) => (h.startsWith("[") ? h.slice(1, h.indexOf("]")) : h.split(":")[0]))
    .filter(Boolean);
  if (hosts.length === 0) throw new ConnectorError(GENERIC);
  return { srv: m[1].toLowerCase() === "mongodb+srv", hosts, options: new URLSearchParams(m[3] ?? "") };
}

// For tests: the driver is simulated (no real database is ever opened by the tests).
export interface MongoLike {
  connect(): Promise<unknown>;
  close(): Promise<void>;
  db(name: string): any;
}
let factory: (uri: string, options: Record<string, unknown>) => MongoLike = (uri, options) => new MongoClient(uri, options as any);
export function setMongoClientFactory(f: typeof factory | null) {
  factory = f ?? ((uri, options) => new MongoClient(uri, options as any));
}

async function connect(config: Config, deps: ConnectorDeps): Promise<MongoLike> {
  const allow = deps?.allowPrivateHosts ?? [];
  const { hosts, options } = mongoHosts(String(config.uri ?? ""));
  for (const key of options.keys()) if (FORBIDDEN_OPTIONS.includes(key.toLowerCase())) throw new ConnectorError(GENERIC);
  const mech = [...options.entries()].find(([k]) => k.toLowerCase() === "authmechanism")?.[1];
  if (mech && !ALLOWED_AUTH.includes(mech.toLowerCase())) throw new ConnectorError(GENERIC);
  try {
    for (const h of hosts) await assertPublicHost(h, allow);
  } catch {
    throw new ConnectorError(GENERIC);
  }
  // The resolution of each connection (SRV hosts included) goes through the same check again. Explicit timeouts.
  const client = factory(config.uri, {
    readPreference: "secondaryPreferred",
    appName: "lecture-seule",
    lookup: safeLookup(allow) as any,
    serverSelectionTimeoutMS: L.serverSelectionTimeoutMs,
    connectTimeoutMS: L.connectTimeoutMs,
    socketTimeoutMS: L.socketTimeoutMs,
  });
  try {
    await client.connect();
  } catch {
    await client.close().catch(() => {});
    throw new ConnectorError(GENERIC, "account", undefined, undefined, undefined, "network");
  }
  return client;
}

// Write actions that disqualify the user (docs.mongodb.com, "Privilege Actions").
const WRITE_ACTIONS = [
  "insert",
  "update",
  "remove",
  "dropCollection",
  "createCollection",
  "dropDatabase",
  "createIndex",
  "dropIndex",
  "renameCollectionSameDB",
  "collMod",
  "convertToCapped",
  "emptycapped",
  "bypassDocumentValidation",
  "dropUser",
  "createUser",
  "grantRole",
  "dropRole",
  "createRole",
  "applyOps",
];

// The user must only be able to read the chosen database: connectionStatus (showPrivileges) lists their permissions.
// A server without authentication is refused: nothing then guarantees read-only access.
async function assertReadOnly(client: MongoLike, database: string): Promise<void> {
  const status = await client.db(database).command({ connectionStatus: 1, showPrivileges: true });
  const info = status?.authInfo ?? {};
  if (!(info.authenticatedUsers ?? []).length)
    throw new ConnectorError(SOURCE_ERRORS.mongoNoUser, "account", undefined, "mongoNoUser", undefined, "permissions");
  const found = new Set<string>();
  for (const p of (info.authenticatedUserPrivileges ?? []) as any[]) {
    const r = p.resource ?? {};
    // Resource that covers the chosen database: this database, all databases (db ""), or the cluster.
    const covers = r.anyResource || r.cluster || r.db === "" || r.db === database;
    if (!covers) continue;
    for (const a of (p.actions ?? []) as string[]) if (WRITE_ACTIONS.includes(a)) found.add(a);
  }
  if (found.size) {
    throw new ConnectorError(
      SOURCE_ERRORS.mongoWriteRole.replace("{actions}", [...found].slice(0, 4).join(", ")),
      "account",
      undefined,
      "mongoWriteRole",
      undefined,
      "permissions",
    );
  }
}

// Readable collections (without the listCollections permission: authorizedCollections).
async function collections(client: MongoLike, database: string): Promise<string[]> {
  const list = await client.db(database).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray();
  return list
    .map((c: any) => String(c.name))
    .filter((n: string) => !n.startsWith("system."))
    .sort()
    .slice(0, L.discoverMaxCollections);
}

function getPath(doc: any, path: string): unknown {
  return path.split(".").reduce((acc, k) => (acc == null ? undefined : acc[k]), doc);
}

function toAttr(v: unknown): AttrValue {
  if (v === undefined || v === null) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof (v as any).toHexString === "function") return (v as any).toHexString();
  if (typeof (v as any).toNumber === "function") return (v as any).toNumber();
  return null;
}

function requireMapping(config: Config): Record<string, string> {
  const mapping = parseMapping(config.mapping);
  if (!mapping.email) throw new ConnectorError(SOURCE_ERRORS.mongoNoEmailField, "definite", undefined, "mongoNoEmailField");
  return mapping;
}

// Paths of the fields of a document (two levels), to help choose.
function fieldPaths(doc: any, prefix = "", depth = 0, out = new Map<string, string>()): Map<string, string> {
  for (const [k, v] of Object.entries(doc ?? {})) {
    const path = prefix ? `${prefix}.${k}` : k;
    const type =
      v === null ? "null" : v instanceof Date ? "date" : Array.isArray(v) ? "array" : typeof (v as any)?.toHexString === "function" ? "objectId" : typeof v;
    if (type === "object" && depth < 1) fieldPaths(v, path, depth + 1, out);
    else if (!out.has(path)) out.set(path, type);
  }
  return out;
}

export const mongodbSource: SourceConnector = {
  kind: "source",
  id: "mongodb",
  async test(config, deps) {
    requireMapping(config);
    const client = await connect(config, deps);
    try {
      await assertReadOnly(client, config.database);
      if (!(await collections(client, config.database)).includes(config.collection)) {
        throw new ConnectorError(SOURCE_ERRORS.mongoNoCollection, "definite", undefined, "mongoNoCollection", undefined, "notFound");
      }
      // Estimated count (collection metadata, without scanning it).
      const records = await client.db(config.database).collection(config.collection).estimatedDocumentCount({ maxTimeMS: L.maxTimeMs });
      return {
        records,
        checks: [
          { id: "mongoReadOnly", level: "ok" },
          ...(records > L.maxDocs ? [{ id: "mongoLarge", level: "warn" as const, vars: { max: L.maxDocs } }] : []),
        ],
      };
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      throw new ConnectorError(GENERIC);
    } finally {
      await client.close();
    }
  },
  async discover(config, deps): Promise<Discovery> {
    const client = await connect(config, deps);
    try {
      await assertReadOnly(client, config.database);
      const names = await collections(client, config.database);
      if (!config.collection || !names.includes(config.collection)) return { collections: names, fields: [] };
      // Small random sample ($sample as the first stage), bounded in time.
      const docs: any[] = await client
        .db(config.database)
        .collection(config.collection)
        .aggregate([{ $sample: { size: L.discoverSample } }], { maxTimeMS: L.maxTimeMs })
        .toArray();
      const counts = new Map<string, { type: string; n: number }>();
      for (const d of docs) for (const [path, type] of fieldPaths(d)) counts.set(path, { type, n: (counts.get(path)?.n ?? 0) + 1 });
      const fields = [...counts.entries()]
        .map(([path, v]) => ({ path, type: v.type, share: docs.length ? Math.round((v.n / docs.length) * 100) / 100 : 0 }))
        .sort((a, b) => b.share - a.share || a.path.localeCompare(b.path))
        .slice(0, L.discoverMaxFields);
      return { collections: names, fields };
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      throw new ConnectorError(GENERIC);
    } finally {
      await client.close();
    }
  },
  async pull(config, deps) {
    const mapping = requireMapping(config);
    const projection: Record<string, 1> = { _id: 1 };
    for (const path of Object.values(mapping)) projection[path] = 1;
    const client = await connect(config, deps);
    try {
      await assertReadOnly(client, config.database);
      const coll = client.db(config.database).collection(config.collection);
      const records: SourceRecord[] = [];
      let last: unknown = undefined;
      let read = 0;
      let truncated = false;
      for (;;) {
        const size = Math.min(L.pageSize, L.maxDocs - read);
        const page: any[] = await coll
          .find(last === undefined ? {} : { _id: { $gt: last } }, { projection, sort: { _id: 1 }, limit: size, maxTimeMS: L.maxTimeMs, batchSize: size })
          .toArray();
        read += page.length;
        for (const doc of page) {
          const email = normalizeEmail(getPath(doc, mapping.email));
          if (!email) continue;
          const attrs: Record<string, AttrValue> = {};
          for (const [attr, path] of Object.entries(mapping)) {
            if (attr === "email") continue;
            attrs[attr] = toAttr(getPath(doc, path));
          }
          records.push({ email, attrs });
        }
        if (page.length < size) break;
        if (read >= L.maxDocs) {
          truncated = true;
          break;
        }
        last = page[page.length - 1]._id;
      }
      return { records, truncated };
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      throw new ConnectorError(GENERIC);
    } finally {
      await client.close();
    }
  },
};
