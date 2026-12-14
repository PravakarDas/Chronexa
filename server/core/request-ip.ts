// Client IP for audit entries. X-Forwarded-For is set by whoever sends the
// request, so it is only trusted when the deployment declares how many
// reverse proxies it runs behind (TRUSTED_PROXY_HOPS). Each trusted proxy
// appends the address it received the request from, so the client is the
// entry that many places from the right; anything further left was supplied
// by the client and is ignored.
//
// Next.js does not expose the socket address to Server Components or Server
// Actions, so with no trusted proxy configured the IP is not recorded (null)
// rather than recorded from a header anyone can forge.
import "server-only";
import { isIP } from "node:net";

const MAX_HOPS = 10;

/** Parses TRUSTED_PROXY_HOPS. Anything but a small non-negative integer means 0. */
export function trustedProxyHops(
  raw: string | undefined = process.env.TRUSTED_PROXY_HOPS,
): number {
  if (!raw || !/^\d{1,2}$/.test(raw.trim())) return 0;
  return Math.min(Number(raw.trim()), MAX_HOPS);
}

function normalise(candidate: string): string | null {
  let ip = candidate.trim();
  // "[2001:db8::1]:443" or "203.0.113.7:51234"
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1];
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip))
    ip = ip.slice(0, ip.lastIndexOf(":"));
  if (ip.toLowerCase().startsWith("::ffff:") && isIP(ip.slice(7)) === 4)
    ip = ip.slice(7);
  return isIP(ip) ? ip : null;
}

/**
 * The client IP, or null when it cannot be determined from a trusted source.
 * `hops` is the number of trusted reverse proxies in front of the app.
 */
export function clientIpFrom(
  headers: Headers,
  hops: number = trustedProxyHops(),
): string | null {
  if (hops <= 0) return null;
  const forwarded = headers.get("x-forwarded-for");
  if (!forwarded) return null;
  const chain = forwarded
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // Fewer entries than trusted proxies: the chain is not what we expect.
  if (chain.length < hops) return null;
  return normalise(chain[chain.length - hops]);
}
