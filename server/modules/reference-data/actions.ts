"use server";

// Server Actions for reference data. Thin adapters over ./service.ts, which
// checks settings.manage itself.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  archiveReferenceItem,
  createReferenceItem,
  restoreReferenceItem,
  setCountryActive,
  setReferenceItemActive,
  updateReferenceItem,
} from "./service";

async function run<T>(
  fn: Parameters<typeof runAction<T>>[0],
): Promise<ActionResult<T>> {
  return runAction(async (actor) => {
    const r = await fn(actor);
    revalidatePath("/admin/reference-data");
    revalidatePath("/clients", "layout");
    return r;
  });
}

export async function setCountryActiveAction(input: unknown) {
  return run((a) => setCountryActive(a, input));
}
export async function createReferenceItemAction(input: unknown) {
  return run((a) => createReferenceItem(a, input));
}
export async function updateReferenceItemAction(input: unknown) {
  return run((a) => updateReferenceItem(a, input));
}
export async function setReferenceItemActiveAction(input: unknown) {
  return run((a) => setReferenceItemActive(a, input));
}
export async function archiveReferenceItemAction(input: unknown) {
  return run((a) => archiveReferenceItem(a, input));
}
export async function restoreReferenceItemAction(input: unknown) {
  return run((a) => restoreReferenceItem(a, input));
}
