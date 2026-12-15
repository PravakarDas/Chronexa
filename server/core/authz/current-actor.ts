// Request-scoped actor for Server Components, Server Actions and route
// handlers. Loaded fresh for every request (memoised only within it).
import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { db } from "@/db";
import { auth } from "@/lib/auth";
import { clientIpFrom } from "../request-ip";
import { type Actor, loadActor } from "./actor";
import { type Grant, grantOf } from "./authorize";

export const getActor = cache(async (): Promise<Actor | null> => {
  const h = await headers();
  const session = await auth.api.getSession({ headers: h });
  if (!session) return null;
  return loadActor(db, session.user.id, {
    via: "session",
    // Null unless TRUSTED_PROXY_IPS is configured; see trusted-proxy.ts.
    ip: clientIpFrom(h) ?? undefined,
    userAgent: h.get("user-agent")?.slice(0, 255) ?? undefined,
  });
});

/** For staff pages: signed in, active employee, active role. */
export async function requireStaffPage(): Promise<Actor> {
  const actor = await getActor();
  if (!actor) redirect("/sign-in");
  if (!actor.hasAccess) redirect("/no-access");
  return actor;
}

/** For a page that needs one permission. Redirects instead of throwing. */
export async function requirePagePermission(
  key: string,
): Promise<{ actor: Actor; grant: Grant }> {
  const actor = await requireStaffPage();
  const grant = grantOf(actor, key);
  if (!grant) redirect("/forbidden");
  return { actor, grant };
}
