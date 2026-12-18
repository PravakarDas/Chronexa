"use server";

// Server Actions for employee management. Thin adapters: every rule lives in
// the services, which authorize the actor themselves.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  activateEmployee,
  createEmployee,
  deactivateEmployee,
  updateEmployee,
} from "./employee-service";
import { resendInvitation, revokeInvitation } from "./invitation-service";

function refresh() {
  revalidatePath("/admin", "layout");
}

export async function createEmployeeAction(
  input: unknown,
): Promise<ActionResult<{ userId: string; invitationSent: boolean }>> {
  return runAction(async (actor) => {
    const r = await createEmployee(actor, input);
    refresh();
    return r;
  });
}

export async function updateEmployeeAction(input: unknown): Promise<
  ActionResult<{
    changed: boolean;
    version: number;
    invitationRevoked: boolean;
  }>
> {
  return runAction(async (actor) => {
    const r = await updateEmployee(actor, input);
    refresh();
    return r;
  });
}

export async function deactivateEmployeeAction(input: unknown): Promise<
  ActionResult<{
    version: number;
    sessionsRevoked: number;
    projectsTransferred: number;
  }>
> {
  return runAction(async (actor) => {
    const r = await deactivateEmployee(actor, input);
    refresh();
    // Projects and tasks may have changed owners (C3).
    revalidatePath("/projects", "layout");
    revalidatePath("/tasks", "layout");
    return r;
  });
}

export async function activateEmployeeAction(
  input: unknown,
): Promise<ActionResult<{ version: number; status: "active" | "invited" }>> {
  return runAction(async (actor) => {
    const r = await activateEmployee(actor, input);
    refresh();
    return r;
  });
}

export async function resendInvitationAction(
  input: unknown,
): Promise<ActionResult<{ sent: boolean; expiresAt: Date }>> {
  return runAction(async (actor) => {
    const r = await resendInvitation(actor, input);
    refresh();
    return r;
  });
}

export async function revokeInvitationAction(
  input: unknown,
): Promise<ActionResult<{ revoked: boolean }>> {
  return runAction(async (actor) => {
    const r = await revokeInvitation(actor, input);
    refresh();
    return r;
  });
}
