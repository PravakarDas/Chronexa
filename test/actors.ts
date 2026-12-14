// Builds actors for service tests: a bootstrapped Super Admin plus one
// employee per preset role.
import { db } from "@/db";
import { type Actor, loadActor } from "@/server/core/authz/actor";
import { AppError } from "@/server/core/authz/errors";
import type { Registry } from "@/server/core/registry";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { createEmployee, createUser } from "./fixtures";

export async function actorOf(
  userId: string,
  registry?: Registry,
): Promise<Actor> {
  const a = await loadActor(
    db,
    userId,
    { via: "test", ip: "127.0.0.1" },
    registry,
  );
  if (!a) throw new Error("no such user");
  return a;
}

export async function setupAccess(registry?: Registry) {
  const sa = await createUser("Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  const admin = await createEmployee("admin");
  const manager = await createEmployee("manager");
  const developer = await createEmployee("developer");
  return {
    users: { superAdmin: sa, admin, manager, developer },
    superAdmin: await actorOf(sa.id, registry),
    admin: await actorOf(admin.id, registry),
    manager: await actorOf(manager.id, registry),
    developer: await actorOf(developer.id, registry),
  };
}

export async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
  return "OK";
}
