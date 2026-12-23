import { auth } from "@/lib/auth";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Deny by default: every path not listed here requires a session.
// Exact-match public pages. There is no public sign-up.
const PUBLIC_PAGES = new Set(["/", "/sign-in", "/forgot-password"]);
// Public pages opened from emailed single-use links (token in the URL
// fragment). They are shown even to a signed-in user, because redirecting
// would discard the fragment.
const LINK_PAGES = new Set(["/invite", "/reset-password"]);
// Better Auth's API and the invitation endpoints handle their own
// authentication and rate limiting per endpoint.
const PUBLIC_API_PREFIXES = ["/api/auth/", "/api/invitations/"];

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // The client portal has its own sessions (server/modules/portal): the staff
  // session is neither read nor required here, and nothing is checked. Every
  // protected portal page and endpoint checks the portal session itself.
  if (pathname === "/portal" || pathname.startsWith("/portal/")) {
    return NextResponse.next();
  }

  if (
    PUBLIC_API_PREFIXES.some((p) => pathname.startsWith(p)) ||
    LINK_PAGES.has(pathname)
  ) {
    return NextResponse.next();
  }

  // Optimistic check only; protected layouts verify the session again
  // server-side (see app/(dashboard)/layout.tsx).
  const session = await auth.api.getSession({
    headers: request.headers,
  });

  const isPublicPage = PUBLIC_PAGES.has(pathname);

  // If accessing a protected route without a session, redirect to sign-in.
  // The sign-in page validates callbackUrl before using it.
  if (!isPublicPage && !session) {
    const signInUrl = new URL("/sign-in", request.url);
    signInUrl.searchParams.set("callbackUrl", `${pathname}${search}`);
    return NextResponse.redirect(signInUrl);
  }

  // Authenticated users have no reason to see the landing or sign-in page.
  if (isPublicPage && session) {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public folder
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
