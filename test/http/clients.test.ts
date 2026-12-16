// Client management over real HTTP, against the production build on
// chronexa_test: page permissions for /clients, /clients/new,
// /clients/[clientId] and /admin/reference-data; out-of-scope clients are
// 404; protected fields never appear in the HTML; the module switch and
// revoked grants apply on the next request.
//
// Synthetic data only; passwords are random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { rolePermission } from "@/server/modules/access/schema";
import { createClient } from "@/server/modules/clients/client-service";
import { actorOf } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
} from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { html, signIn, summary } from "./client";

type Who =
  | "superAdmin"
  | "admin"
  | "developer"
  | "clientsAll"
  | "clientsOwn"
  | "referenceViewer";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let ownClientId: string;
let otherClientId: string;
let ownRoleId: string;

const NOTE = "Synthetic HTTP note c41e";
const EMAIL = "http.hidden@example.test";
const PHONE = "+44 20 7946 0555";
const FORBIDDEN = "→/forbidden";

async function withPassword(u: { id: string }) {
  await db.insert(account).values({
    id: randomUUID(),
    accountId: u.id,
    providerId: "credential",
    userId: u.id,
    password: await hashPassword(password),
  });
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();

  const sa = await createUser("HTTP Clients Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;
  for (const who of ["admin", "developer"] as const) {
    const u = await createEmployee(who, { name: `HTTP Clients ${who}` });
    await withPassword(u);
    users[who] = u;
  }

  await createRoleWithGrants("http_clients_all", [
    ["clients.view", "all"],
    ["clients.create", null],
    ["clients.update", null],
  ]);
  const all = await createEmployee("http_clients_all", {
    name: "HTTP Clients All",
  });
  await withPassword(all);
  users.clientsAll = all;

  const ownRole = await createRoleWithGrants("http_clients_own", [
    ["clients.view", "own"],
  ]);
  ownRoleId = ownRole.id;
  const own = await createEmployee("http_clients_own", {
    name: "HTTP Clients Own",
  });
  await withPassword(own);
  users.clientsOwn = own;

  await createRoleWithGrants("http_reference_viewer", [
    ["settings.view", null],
  ]);
  const ref = await createEmployee("http_reference_viewer", {
    name: "HTTP Reference Viewer",
  });
  await withPassword(ref);
  users.referenceViewer = ref;

  superAdmin = await actorOf(sa.id);
  const mine = await createClient(superAdmin, {
    type: "company",
    name: "HTTP Owned Client",
    ownerUserId: own.id,
    phone: PHONE,
    internalNotes: NOTE,
    primaryContact: { name: "HTTP Visible Name", email: EMAIL },
  });
  ownClientId = mine.clientId;
  otherClientId = (
    await createClient(superAdmin, {
      type: "company",
      name: "HTTP Other Client",
    })
  ).clientId;

  try {
    cookies.superAdmin = await signIn(users.superAdmin.email, password);
  } catch (e) {
    throw new Error(
      `The test server is not using chronexa_test (${(e as Error).message}).`,
    );
  }
  for (const who of Object.keys(users) as Who[]) {
    if (!cookies[who]) cookies[who] = await signIn(users[who].email, password);
  }
});

describe("page access", () => {
  it("anonymous visitors are sent to sign-in", async () => {
    for (const p of [
      "/clients",
      "/clients/new",
      `/clients/${ownClientId}`,
      "/admin/reference-data",
    ]) {
      expect(await summary(p)).toBe("→/sign-in");
    }
  });

  it.each([
    ["superAdmin", "200", "200", "200"],
    ["clientsAll", "200", "200", FORBIDDEN],
    ["clientsOwn", "200", FORBIDDEN, FORBIDDEN],
    ["referenceViewer", FORBIDDEN, FORBIDDEN, "200"],
    ["admin", FORBIDDEN, FORBIDDEN, FORBIDDEN],
    ["developer", FORBIDDEN, FORBIDDEN, FORBIDDEN],
  ] as const)(
    "%s: /clients %s, /clients/new %s, /admin/reference-data %s",
    async (who, list, create, ref) => {
      expect(await summary("/clients", cookies[who])).toBe(list);
      expect(await summary("/clients/new", cookies[who])).toBe(create);
      expect(await summary("/admin/reference-data", cookies[who])).toBe(ref);
    },
  );

  it("client detail: in scope 200, out of scope and unknown 404", async () => {
    expect(await summary(`/clients/${ownClientId}`, cookies.clientsOwn)).toBe(
      "200",
    );
    expect(await summary(`/clients/${otherClientId}`, cookies.clientsOwn)).toBe(
      "404",
    );
    expect(await summary(`/clients/${randomUUID()}`, cookies.superAdmin)).toBe(
      "404",
    );
    expect(await summary("/clients/not-a-uuid", cookies.superAdmin)).toBe(
      "404",
    );
    expect(await summary(`/clients/${otherClientId}`, cookies.developer)).toBe(
      FORBIDDEN,
    );
  });

  it("the own-scope list shows only owned clients", async () => {
    const body = await html("/clients", cookies.clientsOwn);
    expect(body).toContain("HTTP Owned Client");
    expect(body).not.toContain("HTTP Other Client");
  });
});

describe("protected fields never reach the browser", () => {
  // Each tab is requested explicitly, so the checks do not depend on whether
  // inactive tab content is rendered or only present in the RSC payload.
  const TAB_PATHS = (id: string) => [
    `/clients/${id}`,
    `/clients/${id}?tab=contacts`,
    `/clients/${id}?tab=notes`,
    `/clients/${id}?tab=activity`,
  ];

  it("without field permissions, notes, phone and contact email are absent from every page and tab", async () => {
    for (const p of [
      "/clients",
      "/clients?q=HTTP",
      ...TAB_PATHS(ownClientId),
    ]) {
      const body = await html(p, cookies.clientsOwn);
      expect(body).not.toContain(NOTE);
      expect(body).not.toContain(EMAIL);
      expect(body).not.toContain(PHONE);
    }
    // The contacts tab is shown, with names only.
    const contacts = await html(
      `/clients/${ownClientId}?tab=contacts`,
      cookies.clientsOwn,
    );
    expect(contacts).toContain("HTTP Visible Name");
  });

  it("Super Admin sees them on their tabs", async () => {
    expect(
      await html(`/clients/${ownClientId}?tab=contacts`, cookies.superAdmin),
    ).toContain(EMAIL);
    expect(
      await html(`/clients/${ownClientId}?tab=notes`, cookies.superAdmin),
    ).toContain(NOTE);
  });
});

describe("changes apply on the next request", () => {
  it("revoking clients.view takes effect without signing out", async () => {
    expect(await summary("/clients", cookies.clientsOwn)).toBe("200");
    await db.delete(rolePermission).where(eq(rolePermission.roleId, ownRoleId));
    expect(await summary("/clients", cookies.clientsOwn)).toBe(FORBIDDEN);
    expect(await summary(`/clients/${ownClientId}`, cookies.clientsOwn)).toBe(
      FORBIDDEN,
    );
  });

  it("disabling the Clients module blocks Super Admin too", async () => {
    await setModuleEnabled(superAdmin, {
      moduleKey: "clients",
      enabled: false,
    });
    try {
      expect(await summary("/clients", cookies.superAdmin)).toBe(FORBIDDEN);
      expect(await summary(`/clients/${ownClientId}`, cookies.superAdmin)).toBe(
        FORBIDDEN,
      );
    } finally {
      await setModuleEnabled(superAdmin, {
        moduleKey: "clients",
        enabled: true,
      });
    }
    expect(await summary("/clients", cookies.superAdmin)).toBe("200");
  });
});
