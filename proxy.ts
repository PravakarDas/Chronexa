import { auth } from "@/lib/auth";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Deny by default: every path not listed here requires a session.
// Exact-match public pages. The landing page and the sign-in page are the
// only public UI; there is no public sign-up or password-reset flow.
const PUBLIC_PAGES = new Set(["/", "/sign-in"]);
// Better Auth's API handles its own authentication per endpoint.
const PUBLIC_API_PREFIX = "/api/auth/";

export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (pathname.startsWith(PUBLIC_API_PREFIX)) {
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
