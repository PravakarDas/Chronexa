// Client IP for audit entries and authentication. The trust rules live in
// trusted-proxy.ts and are shared with Better Auth (sessions and rate
// limiting) through the auth route handler, so every subsystem records the
// same address for the same request.
//
// X-Forwarded-For is read only when TRUSTED_PROXY_IPS lists the reverse
// proxies in front of the app; otherwise the IP is not recorded (null) rather
// than recorded from a header anyone can forge.
import "server-only";
import {
  type Cidr,
  clientIpFromForwarded,
  parseTrustedProxies,
} from "./trusted-proxy";

let cached: { raw: string | undefined; proxies: Cidr[] } | null = null;

/**
 * The trusted proxies from TRUSTED_PROXY_IPS. Throws on an invalid value
 * (fail closed); instrumentation.ts refuses to start the server in that case.
 */
export function trustedProxies(
  raw: string | undefined = process.env.TRUSTED_PROXY_IPS,
): Cidr[] {
  if (cached && cached.raw === raw) return cached.proxies;
  const proxies = parseTrustedProxies(raw);
  cached = { raw, proxies };
  return proxies;
}

/**
 * The client IP, or null when it cannot be determined from a trusted source.
 */
export function clientIpFrom(
  headers: Headers,
  proxies: readonly Cidr[] = trustedProxies(),
): string | null {
  return clientIpFromForwarded(headers, proxies);
}
