// Database error mapping for client services (rethrowClientError): only the
// archived-client guards produce the "archived" message; every other
// permission error (other guards, missing runtime grants) gets the generic
// protected-record message, without database details.
import { beforeEach, describe, expect, it } from "vitest";
import { pool } from "@/db";
import { AppError } from "@/server/core/authz/errors";
import {
  ARCHIVED_GUARD_MESSAGES,
  archiveClient,
  rethrowClientError,
} from "@/server/modules/clients/client-service";
import { addContact } from "@/server/modules/clients/contact-service";
import { setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { makeClient } from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
});

const ARCHIVED_TEXT =
  "This client is archived and read-only. Restore it first.";

/** The AppError rethrowClientError turns `e` into. */
function mapped(e: unknown): AppError {
  try {
    rethrowClientError(e);
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  throw new Error("rethrowClientError returned");
}

async function dbError(sql: string, params: unknown[] = []): Promise<unknown> {
  try {
    await pool.query(sql, params);
  } catch (e) {
    return e;
  }
  throw new Error(`Expected "${sql}" to fail`);
}

async function archivedClientWithContact() {
  const { clientId } = await makeClient(ctx.superAdmin);
  const c = await addContact(ctx.superAdmin, {
    clientId,
    name: "Guarded Contact",
    email: "guarded@example.test",
  });
  await archiveClient(ctx.superAdmin, { clientId, expectedVersion: 1 });
  return { clientId, contactId: c.contactId };
}

describe("archived-client guard errors", () => {
  it("the guard messages in migration 0005 match ARCHIVED_GUARD_MESSAGES", async () => {
    const { clientId, contactId } = await archivedClientWithContact();
    const clientErr = (await dbError(
      "update client set industry = 'Changed' where id = $1",
      [clientId],
    )) as { code: string; message: string };
    const contactErr = (await dbError(
      "update client_contact set job_title = 'Changed' where id = $1",
      [contactId],
    )) as { code: string; message: string };
    expect(clientErr.code).toBe("42501");
    expect(contactErr.code).toBe("42501");
    expect([clientErr.message, contactErr.message].sort()).toEqual(
      [...ARCHIVED_GUARD_MESSAGES].sort(),
    );
  });

  it("map to the archived-client conflict, also when wrapped as an error cause", async () => {
    const { clientId, contactId } = await archivedClientWithContact();
    for (const e of [
      await dbError("update client set industry = 'Changed' where id = $1", [
        clientId,
      ]),
      await dbError(
        "update client_contact set job_title = 'Changed' where id = $1",
        [contactId],
      ),
      await dbError(
        "insert into client_contact (client_id, name, email) values ($1, 'Late Contact', 'late@example.test')",
        [clientId],
      ),
    ]) {
      for (const err of [e, new Error("Failed query", { cause: e })]) {
        const m = mapped(err);
        expect(m.code).toBe("CONFLICT");
        expect(m.message).toBe(ARCHIVED_TEXT);
      }
    }
  });
});

describe("other permission errors", () => {
  it("other guards get the generic message, not the archived one", async () => {
    const { clientId } = await makeClient(ctx.superAdmin);
    const deleteErr = await dbError("delete from client where id = $1", [
      clientId,
    ]);
    const codeErr = await dbError(
      "update client set code = 'CL-99999' where id = $1",
      [clientId],
    );
    for (const e of [deleteErr, codeErr]) {
      const m = mapped(e);
      expect(m.code).toBe("FORBIDDEN");
      expect(m.message).toBe(
        "This record is protected and cannot be changed that way.",
      );
      expect(m.message).not.toContain("archived");
    }
  });

  it("a missing runtime grant gets the generic message and no database details", () => {
    // Shape of node-postgres' error for a table the role has no privilege on.
    const pgErr = Object.assign(
      new Error("permission denied for table client"),
      {
        code: "42501",
        severity: "ERROR",
      },
    );
    for (const err of [
      pgErr,
      new Error('Failed query: insert into "client" …', { cause: pgErr }),
    ]) {
      const m = mapped(err);
      expect(m.code).toBe("FORBIDDEN");
      expect(m.message).toBe(
        "This record is protected and cannot be changed that way.",
      );
      expect(
        JSON.stringify({ message: m.message, details: m.details }),
      ).not.toMatch(/permission denied|client|insert/i);
    }
  });
});
