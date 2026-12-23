"use server";

// Server Actions for staff-side portal management. Thin adapters: every rule
// lives in the services, which authorise the actor and the client's scope
// themselves. Nothing here serves portal clients.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  addPortalAccess,
  deactivatePortalAccess,
  disablePortal,
  enablePortal,
  reactivatePortalAccess,
  removePortalAccess,
  resendActivationEmail,
  revokePortalSessions,
} from "./access-service";

async function run<T>(
  fn: Parameters<typeof runAction<T>>[0],
): Promise<ActionResult<T>> {
  return runAction(async (actor) => {
    const r = await fn(actor);
    revalidatePath("/clients", "layout");
    return r;
  });
}

export async function enablePortalAction(input: unknown) {
  return run((a) => enablePortal(a, input));
}
export async function disablePortalAction(input: unknown) {
  return run((a) => disablePortal(a, input));
}
export async function addPortalAccessAction(input: unknown) {
  return run((a) => addPortalAccess(a, input));
}
export async function deactivatePortalAccessAction(input: unknown) {
  return run((a) => deactivatePortalAccess(a, input));
}
export async function reactivatePortalAccessAction(input: unknown) {
  return run((a) => reactivatePortalAccess(a, input));
}
export async function removePortalAccessAction(input: unknown) {
  return run((a) => removePortalAccess(a, input));
}
export async function resendActivationEmailAction(input: unknown) {
  return run((a) => resendActivationEmail(a, input));
}
export async function revokePortalSessionsAction(input: unknown) {
  return run((a) => revokePortalSessions(a, input));
}
