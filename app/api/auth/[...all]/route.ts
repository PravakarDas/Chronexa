import { auth } from "@/lib/auth";
import { clientIpFrom, trustedProxies } from "@/server/core/request-ip";
import { CLIENT_IP_HEADER } from "@/server/core/trusted-proxy";

// Better Auth records the session IP and keys its rate limiter on
// CLIENT_IP_HEADER only (lib/auth.ts). This handler is the single place that
// sets it, from the same trust rules as the audit log
// (server/core/trusted-proxy.ts). Any client-supplied copy is discarded.
async function handle(request: Request): Promise<Response> {
  const proxies = trustedProxies();
  const ip = clientIpFrom(request.headers, proxies);

  // Behind a trusted proxy every real request carries a resolvable client IP.
  // Refuse the rest instead of counting them in one shared rate-limit bucket,
  // which would let one sender lock everybody out of signing in.
  if (proxies.length > 0 && !ip) {
    return Response.json(
      {
        code: "CLIENT_IP_UNAVAILABLE",
        message: "The request did not arrive through a trusted proxy.",
      },
      { status: 403 },
    );
  }

  const headers = new Headers(request.headers);
  headers.delete(CLIENT_IP_HEADER);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  // Rebuilt from its parts: `new Request(nextRequest, init)` cannot copy
  // Next.js's Request subclass in Node.js (undici private fields).
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const forwarded = new Request(request.url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : null,
    signal: request.signal,
    // Required by Node.js when the body is a stream.
    ...(hasBody ? { duplex: "half" } : {}),
  } as RequestInit);
  return auth.handler(forwarded);
}

export const GET = handle;
export const POST = handle;
