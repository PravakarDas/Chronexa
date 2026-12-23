// The signed-in portal client for Server Components. Every protected portal
// page calls requirePortalSession() or requirePortalCompany() itself: a
// layout is not re-rendered on navigation, and proxy.ts checks nothing here.
import "server-only";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { portalCookieName } from "./cookie";
import { PORTAL_PATH } from "./grant-service";
import { readPortalSession } from "./session-service";

/** For the query service, which checks the session again by itself. */
export const portalToken = async () =>
  (await cookies()).get(portalCookieName())?.value;

/** Memoised within one request only. */
export const getPortalSession = cache(async () =>
  readPortalSession(await portalToken()),
);

export async function requirePortalSession() {
  const session = await getPortalSession();
  if (!session) redirect(`${PORTAL_PATH}?ended=1`);
  return session;
}

/** The company in the URL. Unknown and unauthorised ids look the same: 404. */
export async function requirePortalCompany(clientId: string) {
  const session = await requirePortalSession();
  const company = session.companies.find((c) => c.id === clientId);
  if (!company) notFound();
  return { session, company };
}

/** A `?page=` value as a number; the queries keep it within their pages. */
export const pageParam = (v: string | string[] | undefined) =>
  Number.parseInt(String(v), 10) || 1;
