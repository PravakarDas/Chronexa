// Uniform result type for Server Actions. Known errors return their code and
// message; anything else is logged server-side and returned as a generic
// failure so internals are not exposed to the browser.
import "server-only";
import type { Actor } from "./authz/actor";
import { getActor } from "./authz/current-actor";
import { isAppError, unauthenticated } from "./authz/errors";

export type ActionResult<T = null> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: string;
      message: string;
      details?: Record<string, unknown>;
    };

export async function runAction<T>(
  fn: (actor: Actor) => Promise<T>,
): Promise<ActionResult<T>> {
  try {
    const actor = await getActor();
    if (!actor) throw unauthenticated();
    return { ok: true, data: await fn(actor) };
  } catch (e) {
    if (isAppError(e)) {
      return {
        ok: false,
        code: e.code,
        message: e.message,
        details: e.details,
      };
    }
    console.error(
      "[action] Unexpected error:",
      e instanceof Error ? e.message : e,
    );
    return {
      ok: false,
      code: "INTERNAL",
      message: "Something went wrong. Please try again.",
    };
  }
}
