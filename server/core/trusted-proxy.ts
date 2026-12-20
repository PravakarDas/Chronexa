// Trusted reverse proxy configuration and client IP resolution.
//
// One rule set for every place that records or keys on a client IP: Better
// Auth sessions and rate limiting (through app/api/auth/[...all]/route.ts) and
// audit entries (through server/core/request-ip.ts).
//
// X-Forwarded-For is written by whoever sends the request. It is read only
// when TRUSTED_PROXY_IPS lists the reverse proxies in front of the app. The
// chain is then walked from the right: entries added by trusted proxies are
// skipped, and the first untrusted address is the client. Anything a client
// put further left is ignored. A malformed entry or an unexpected chain gives
// no IP at all (fail closed). Without TRUSTED_PROXY_IPS no forwarding header
// is trusted and the IP is unknown, because Next.js does not expose the socket
// address to route handlers, Server Components or Server Actions.
//
// Deliberately free of "server-only" and Node-only imports, so it also loads
// in instrumentation.ts and lib/auth.ts.

/** Header that the auth route handler sets for Better Auth. Never trusted from clients. */
export const CLIENT_IP_HEADER = "x-chronexa-client-ip";

const MAX_PROXY_ENTRIES = 20;
const MAX_FORWARDED_ENTRIES = 20;
// A proxy range broader than this would also cover client addresses.
const MIN_PREFIX = { 4: 8, 6: 32 } as const;

export class TrustedProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrustedProxyConfigError";
  }
}

type Family = 4 | 6;
export interface Cidr {
  family: Family;
  bytes: Uint8Array;
  prefix: number;
  /** Canonical text form, for logs and docs. */
  text: string;
}

function parseIPv4(s: string): Uint8Array | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const p = parts[i];
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith("0")))
      return null;
    const n = Number(p);
    if (n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIPv6(input: string): Uint8Array | null {
  let s = input.toLowerCase();
  if (s.includes("%")) return null; // zone ids are never valid here
  // Trailing dotted IPv4 (::ffff:192.0.2.1) → two hex groups.
  const lastColon = s.lastIndexOf(":");
  if (lastColon !== -1 && s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (!v4) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (halves.length === 2 ? groups < 1 : head.length !== 8) return null;
  const all = [...head, ...Array(groups).fill("0"), ...tail];
  if (all.length !== 8) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(all[i])) return null;
    const n = parseInt(all[i], 16);
    out[i * 2] = n >> 8;
    out[i * 2 + 1] = n & 0xff;
  }
  return out;
}

function isV4Mapped(b: Uint8Array): boolean {
  return (
    b.length === 16 &&
    b.slice(0, 10).every((x) => x === 0) &&
    b[10] === 0xff &&
    b[11] === 0xff
  );
}

function formatIp(family: Family, b: Uint8Array): string {
  if (family === 4) return Array.from(b).join(".");
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2)
    groups.push(((b[i] << 8) | b[i + 1]).toString(16));
  // Compress the longest run of zero groups (RFC 5952).
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === "0") j += 1;
    if (j - i > bestLen && j - i > 1) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (bestStart === -1) return groups.join(":");
  return `${groups.slice(0, bestStart).join(":")}::${groups.slice(bestStart + bestLen).join(":")}`;
}

/** Parses a bare IP address. IPv4-mapped IPv6 becomes IPv4. */
function parseIp(raw: string): { family: Family; bytes: Uint8Array } | null {
  if (raw.length === 0 || raw.length > 45) return null;
  const v4 = parseIPv4(raw);
  if (v4) return { family: 4, bytes: v4 };
  const v6 = raw.includes(":") ? parseIPv6(raw) : null;
  if (!v6) return null;
  if (isV4Mapped(v6)) return { family: 4, bytes: v6.slice(12) };
  return { family: 6, bytes: v6 };
}

/**
 * Normalises one X-Forwarded-For entry: strips a port ("203.0.113.7:51234",
 * "[2001:db8::1]:443") and converts IPv4-mapped IPv6. Null when not an IP.
 */
export function normaliseForwardedEntry(entry: string): string | null {
  let s = entry.trim();
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
  if (bracketed) s = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(s))
    s = s.slice(0, s.lastIndexOf(":"));
  const ip = parseIp(s);
  return ip ? formatIp(ip.family, ip.bytes) : null;
}

function parseCidr(entry: string): Cidr {
  const [addr, prefixText, extra] = entry.split("/");
  if (extra !== undefined)
    throw new TrustedProxyConfigError(
      `"${entry}" is not an IP address or CIDR range.`,
    );
  const ip = parseIp(addr.trim());
  if (!ip)
    throw new TrustedProxyConfigError(
      `"${entry}" is not an IP address or CIDR range.`,
    );
  const max = ip.family === 4 ? 32 : 128;
  let prefix = max;
  if (prefixText !== undefined) {
    if (!/^\d{1,3}$/.test(prefixText.trim()))
      throw new TrustedProxyConfigError(
        `"${entry}" has an invalid prefix length.`,
      );
    prefix = Number(prefixText.trim());
    if (prefix > max)
      throw new TrustedProxyConfigError(
        `"${entry}" has an invalid prefix length.`,
      );
    // An IPv4-mapped range written in IPv6 form keeps its IPv4 meaning.
    if (ip.family === 4 && addr.includes(":"))
      prefix = Math.max(0, prefix - 96);
  }
  if (prefix < MIN_PREFIX[ip.family]) {
    throw new TrustedProxyConfigError(
      `"${entry}" is too broad: list only the addresses of your reverse proxies (at most /${MIN_PREFIX[4]} for IPv4, /${MIN_PREFIX[6]} for IPv6).`,
    );
  }
  // Zero the host bits so "10.1.2.3/24" means "10.1.2.0/24".
  const bytes = ip.bytes.slice();
  for (let bit = prefix; bit < max; bit += 1)
    bytes[bit >> 3] &= ~(0x80 >> (bit & 7));
  return {
    family: ip.family,
    bytes,
    prefix,
    text: `${formatIp(ip.family, bytes)}/${prefix}`,
  };
}

/**
 * Parses TRUSTED_PROXY_IPS: comma-separated IP addresses or CIDR ranges.
 * Unset or empty means "no trusted proxy". Any invalid entry throws, so a typo
 * can never silently widen or disable the trust rules.
 */
export function parseTrustedProxies(raw: string | undefined): Cidr[] {
  if (raw === undefined || raw.trim() === "") return [];
  const entries = raw.split(",").map((s) => s.trim());
  if (entries.some((e) => e === ""))
    throw new TrustedProxyConfigError(
      "TRUSTED_PROXY_IPS contains an empty entry.",
    );
  if (entries.length > MAX_PROXY_ENTRIES)
    throw new TrustedProxyConfigError(
      `TRUSTED_PROXY_IPS lists more than ${MAX_PROXY_ENTRIES} entries.`,
    );
  return entries.map(parseCidr);
}

function inCidr(
  ip: { family: Family; bytes: Uint8Array },
  cidr: Cidr,
): boolean {
  if (ip.family !== cidr.family) return false;
  const full = cidr.prefix >> 3;
  for (let i = 0; i < full; i += 1)
    if (ip.bytes[i] !== cidr.bytes[i]) return false;
  const rem = cidr.prefix & 7;
  if (rem === 0) return true;
  const mask = (0xff << (8 - rem)) & 0xff;
  return (ip.bytes[full] & mask) === (cidr.bytes[full] & mask);
}

/**
 * The client IP from X-Forwarded-For, or null when it cannot be determined
 * from a trusted source. With no trusted proxies, always null.
 */
export function clientIpFromForwarded(
  headers: Headers,
  proxies: readonly Cidr[],
): string | null {
  if (proxies.length === 0) return null;
  const header = headers.get("x-forwarded-for");
  if (!header) return null;
  const chain = header.split(",").map((s) => s.trim());
  if (chain.length > MAX_FORWARDED_ENTRIES || chain.some((s) => s === ""))
    return null;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const normalised = normaliseForwardedEntry(chain[i]);
    if (!normalised) return null; // malformed hop: fail closed
    const ip = parseIp(normalised)!;
    if (proxies.some((p) => inCidr(ip, p))) continue;
    return normalised;
  }
  return null; // every entry was a trusted proxy
}

/**
 * The address to count requests by: an IPv4 address as it is, and the /64
 * network of an IPv6 address (one customer can use every address in it).
 */
export function ipNetwork(ip: string): string {
  const parsed = parseIp(ip);
  if (!parsed || parsed.family === 4) return ip;
  return `${formatIp(6, parsed.bytes.slice().fill(0, 8))}/64`;
}

// ---------------------------------------------------------------------------
// Deployment checks (run at server start by instrumentation.ts)

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(raw).hostname);
  } catch {
    return false;
  }
}

export type ProxyMode =
  /** Requests arrive through the reverse proxies in TRUSTED_PROXY_IPS. */
  | "proxy"
  /** Local development or a local production build: no proxy, IP unknown. */
  | "direct";

/**
 * Validates the deployment's proxy and URL settings. Throws a
 * TrustedProxyConfigError when the app must not start:
 * - TRUSTED_PROXY_IPS is invalid (any environment);
 * - in production, BETTER_AUTH_URL is missing, or is not https and not a
 *   loopback address (cookies would not be Secure);
 * - in production on a non-loopback URL, TRUSTED_PROXY_IPS is not set, so
 *   client IPs (rate limiting, sessions, audit) would be unknown.
 * A loopback BETTER_AUTH_URL keeps `pnpm dev`, local production builds and the
 * isolated HTTP test suite working without a proxy.
 */
export function checkDeploymentConfig(
  env: Record<string, string | undefined>,
): {
  mode: ProxyMode;
  proxies: Cidr[];
} {
  const proxies = parseTrustedProxies(env.TRUSTED_PROXY_IPS);
  if (env.NODE_ENV === "production") {
    const url = env.BETTER_AUTH_URL;
    if (!url)
      throw new TrustedProxyConfigError(
        "BETTER_AUTH_URL must be set in production.",
      );
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new TrustedProxyConfigError("BETTER_AUTH_URL is not a valid URL.");
    }
    const loopback = isLoopbackUrl(url);
    if (parsed.protocol !== "https:" && !loopback) {
      throw new TrustedProxyConfigError(
        "BETTER_AUTH_URL must use https in production (Secure cookies). Plain http is allowed only for a loopback address.",
      );
    }
    if (proxies.length === 0 && !loopback) {
      throw new TrustedProxyConfigError(
        "TRUSTED_PROXY_IPS must list the reverse proxy in production. Without it client IPs are unknown and rate limiting cannot tell clients apart.",
      );
    }
  }
  return { mode: proxies.length > 0 ? "proxy" : "direct", proxies };
}
