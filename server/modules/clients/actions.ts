"use server";

// Server Actions for clients and contacts. Thin adapters: every rule lives
// in the services, which authorise the actor and the client's scope
// themselves. Direct calls with forged ids or fields get the same checks.
import { revalidatePath } from "next/cache";
import { type ActionResult, runAction } from "@/server/core/action-result";
import {
  activateClient,
  archiveClient,
  createClient,
  deactivateClient,
  restoreClient,
  updateClient,
} from "./client-service";
import {
  addContact,
  deactivateContact,
  reactivateContact,
  setPrimaryContact,
  updateContact,
} from "./contact-service";

function refresh() {
  revalidatePath("/clients", "layout");
}

async function run<T>(
  fn: Parameters<typeof runAction<T>>[0],
): Promise<ActionResult<T>> {
  return runAction(async (actor) => {
    const r = await fn(actor);
    refresh();
    return r;
  });
}

export async function createClientAction(input: unknown) {
  return run((a) => createClient(a, input));
}
export async function updateClientAction(input: unknown) {
  return run((a) => updateClient(a, input));
}
export async function activateClientAction(input: unknown) {
  return run((a) => activateClient(a, input));
}
export async function deactivateClientAction(input: unknown) {
  return run((a) => deactivateClient(a, input));
}
export async function archiveClientAction(input: unknown) {
  return run((a) => archiveClient(a, input));
}
export async function restoreClientAction(input: unknown) {
  return run((a) => restoreClient(a, input));
}
export async function addContactAction(input: unknown) {
  return run((a) => addContact(a, input));
}
export async function updateContactAction(input: unknown) {
  return run((a) => updateContact(a, input));
}
export async function setPrimaryContactAction(input: unknown) {
  return run((a) => setPrimaryContact(a, input));
}
export async function deactivateContactAction(input: unknown) {
  return run((a) => deactivateContact(a, input));
}
export async function reactivateContactAction(input: unknown) {
  return run((a) => reactivateContact(a, input));
}
