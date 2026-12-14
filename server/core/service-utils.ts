// Shared helpers for services: input parsing and database error translation.
import "server-only";
import type { z } from "zod";
import type { Actor } from "./authz/actor";
import { AppError, conflict, forbidden, validation } from "./authz/errors";
import type { AuditContext } from "./audit/schema";

/** Parses input or throws a VALIDATION AppError with field messages. */
export function parseInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw validation("Some values are not valid.", {
      issues: result.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return result.data;
}

/**
 * Maps Postgres errors raised by constraints and integrity triggers to
 * AppErrors. Messages stay generic; the raw database text is not exposed.
 */
export function translateDbError(e: unknown): never {
  if (e instanceof AppError) throw e;
  const code =
    (e as { cause?: { code?: string } })?.cause?.code ??
    (e as { code?: string })?.code;
  switch (code) {
    case "23505":
      throw conflict("That value is already in use.");
    case "42501":
      throw forbidden(
        "This record is protected and cannot be changed that way.",
      );
    case "23001":
    case "23503":
      throw conflict("This record is still in use.");
    case "23514":
      throw conflict("The change would break a data rule.");
    case "40001":
    case "40P01":
      throw conflict(
        "Another change happened at the same time. Please try again.",
      );
    default:
      throw e;
  }
}

export function auditContext(actor: Actor): AuditContext {
  return {
    via: actor.context.via,
    ip: actor.context.ip,
    userAgent: actor.context.userAgent,
    requestId: actor.context.requestId,
  };
}
