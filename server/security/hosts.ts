import dns from "node:dns";
import net from "node:net";

// Addresses an integration must never reach from the server: loopback, private networks,
// link-local (including the hosts' metadata, 169.254.169.254 and fd00:ec2::254), reserved addresses.
// Explicit exception for development: ALLOW_PRIVATE_HOSTS (deps.allowPrivateHosts), empty by default.

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}

const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function v4Blocked(ip: string): boolean {
  const n = v4ToInt(ip);
  return V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (v4ToInt(base) & mask);
  });
}

function expandV6(ip: string): number[] {
  let s = ip.toLowerCase().split("%")[0];
  // Ends with a dotted IPv4 (::ffff:1.2.3.4).
  const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const n = v4ToInt(tail[1]);
    s = s.slice(0, -tail[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, rest] = s.split("::");
  const a = head ? head.split(":") : [];
  const b = rest !== undefined && rest !== "" ? rest.split(":") : [];
  const zeros = rest !== undefined ? Array(8 - a.length - b.length).fill("0") : [];
  return [...a, ...zeros, ...b].map((g) => parseInt(g || "0", 16));
}

function v6Blocked(ip: string): boolean {
  const g = expandV6(ip);
  if (g.length !== 8 || g.some((x) => Number.isNaN(x))) return true;
  const allZero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  if (allZero(0, 8)) return true; // ::
  if (allZero(0, 7) && g[7] === 1) return true; // ::1
  // IPv4 in IPv6: ::ffff:a.b.c.d, ::a.b.c.d, 64:ff9b::a.b.c.d (NAT64).
  const embedded = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  if (allZero(0, 5) && (g[5] === 0xffff || g[5] === 0)) return v4Blocked(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b && allZero(2, 6)) return v4Blocked(embedded);
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local addresses, including fd00:ec2::254)
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return v4Blocked(ip);
  if (net.isIPv6(ip)) return v6Blocked(ip);
  return true;
}

function allowed(host: string, allow: string[] = []): boolean {
  return allow.includes(host.toLowerCase().replace(/^\[|\]$/g, ""));
}

export class BlockedHostError extends Error {}

// "lookup" function for net/tls (and the MongoDB driver): resolves the name then refuses any internal
// address. Used on each connection, it also protects against a name that changes address between two resolutions.
export function safeLookup(allow: string[] = []) {
  return (hostname: string, options: dns.LookupOptions, callback: (...args: any[]) => void) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      const list = addresses as dns.LookupAddress[];
      if (!allowed(hostname, allow) && list.some((a) => isBlockedAddress(a.address))) return callback(new BlockedHostError(hostname));
      if (options.all) return callback(null, list);
      const first = list[0];
      if (!first) return callback(new BlockedHostError(hostname));
      callback(null, first.address, first.family);
    });
  };
}

// Checks a host before connecting to it (name or literal address).
export async function assertPublicHost(host: string, allow: string[] = []): Promise<void> {
  const h = host.replace(/^\[|\]$/g, "");
  if (allowed(h, allow)) return;
  if (net.isIP(h)) {
    if (isBlockedAddress(h)) throw new BlockedHostError(h);
    return;
  }
  const list = await dns.promises.lookup(h, { all: true }).catch(() => {
    throw new BlockedHostError(h);
  });
  if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) throw new BlockedHostError(h);
}
