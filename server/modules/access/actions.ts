"use server";

// Server Actions for access management. Thin adapters: every rule lives in
// the services, which authorize the actor themselves.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import { assignRole } from "./assignment-service";
import { setModuleEnabled } from "./module-service";
import {
  archiveRole,
  createRole,
  duplicateRole,
  restoreRole,
  setRoleActive,
  updateRole,
} from "./role-service";

function refreshAdmin() {
  revalidatePath("/admin", "layout");
}

export async function createRoleAction(
  input: unknown,
): Promise<ActionResult<{ id: string; key: string }>> {
  return runAction(async (actor) => {
    const r = await createRole(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function duplicateRoleAction(
  input: unknown,
): Promise<ActionResult<{ id: string; key: string }>> {
  return runAction(async (actor) => {
    const r = await duplicateRole(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function updateRoleAction(
  input: unknown,
): Promise<ActionResult<{ version: number }>> {
  return runAction(async (actor) => {
    const r = await updateRole(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function setRoleActiveAction(
  input: unknown,
): Promise<ActionResult<{ version: number }>> {
  return runAction(async (actor) => {
    const r = await setRoleActive(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function archiveRoleAction(
  input: unknown,
): Promise<ActionResult<{ version: number }>> {
  return runAction(async (actor) => {
    const r = await archiveRole(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function restoreRoleAction(
  input: unknown,
): Promise<ActionResult<{ version: number }>> {
  return runAction(async (actor) => {
    const r = await restoreRole(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function assignRoleAction(
  input: unknown,
): Promise<ActionResult<{ changed: boolean }>> {
  return runAction(async (actor) => {
    const r = await assignRole(actor, input);
    refreshAdmin();
    return r;
  });
}

export async function setModuleEnabledAction(
  input: unknown,
): Promise<ActionResult<{ changed: boolean; affected: string[] }>> {
  return runAction(async (actor) => {
    const r = await setModuleEnabled(actor, input);
    // Module changes affect navigation for everyone.
    revalidatePath("/", "layout");
    return r;
  });
}
