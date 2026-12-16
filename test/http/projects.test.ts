// Project Management over real HTTP, against the production build on
// chronexa_test: page permissions for /projects, /projects/new,
// /projects/[projectId] and /admin/project-statuses; out-of-scope projects
// are 404; clients, internal notes and pricing never reach viewers without
// access to them; Markdown is rendered without raw HTML or unsafe links;
// revoked grants and the module switch apply on the next request.
//
// Synthetic data only; passwords are random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { rolePermission } from "@/server/modules/access/schema";
import { createClient } from "@/server/modules/clients/client-service";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import { setProjectPricing } from "@/server/modules/projects/pricing-service";
import { createProject } from "@/server/modules/projects/project-service";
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
  | "developer"
  | "projectsAll"
  | "assignee"
  | "assignedCreator"
  | "statusAdmin";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let assignedProjectId: string;
let otherProjectId: string;
let assigneeRoleId: string;
let hiddenClientId: string;

const CLIENT_NAME = "HTTP Hidden Client 7a2f";
const INTERNAL = "Synthetic internal note 93be";
const AMOUNT = "48213.77";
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

async function employee(roleKey: string, name: string) {
  const u = await createEmployee(roleKey, { name });
  await withPassword(u);
  return u;
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();

  const sa = await createUser("HTTP Projects Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;
  users.developer = await employee("developer", "HTTP Projects Developer");

  await createRoleWithGrants("http_projects_all", [
    ["projects.view", "all"],
    ["projects.create", null],
    ["clients.view", "all"],
  ]);
  users.projectsAll = await employee("http_projects_all", "HTTP Projects All");

  // Assigned project access, no client access, no field access.
  const assigneeRole = await createRoleWithGrants("http_projects_assigned", [
    ["projects.view", "assigned"],
    ["projects.view_activity", "assigned"],
  ]);
  assigneeRoleId = assigneeRole.id;
  users.assignee = await employee(
    "http_projects_assigned",
    "HTTP Projects Assignee",
  );

  // Client access only through a project assignment, plus projects.create:
  // may see the client but never create projects for it (review M1).
  await createRoleWithGrants("http_projects_assigned_creator", [
    ["projects.view", "assigned"],
    ["projects.create", null],
    ["clients.view", "assigned"],
  ]);
  users.assignedCreator = await employee(
    "http_projects_assigned_creator",
    "HTTP Assigned Creator",
  );

  await createRoleWithGrants("http_project_statuses", [
    ["projects.view", "own"],
    ["projects.manage_statuses", null],
  ]);
  users.statusAdmin = await employee(
    "http_project_statuses",
    "HTTP Status Admin",
  );

  superAdmin = await actorOf(sa.id);
  const { clientId } = await createClient(superAdmin, {
    type: "company",
    name: CLIENT_NAME,
  });
  hiddenClientId = clientId;
  assignedProjectId = (
    await createProject(superAdmin, {
      clientId,
      name: "HTTP Assigned Project",
      internalNotes: INTERNAL,
      description:
        "Intro <script>window.__x=1</script> [bad](javascript:alert(1)) [good](https://example.test/ok) ![img](https://tracker.example.test/p.png)",
    })
  ).projectId;
  await setProjectPricing(superAdmin, {
    projectId: assignedProjectId,
    expectedPricingVersion: null,
    pricingModel: "fixed",
    currencyCode: "USD",
    agreedAmount: AMOUNT,
  });
  await addAssignment(superAdmin, {
    projectId: assignedProjectId,
    userId: users.assignee.id,
  });
  await addAssignment(superAdmin, {
    projectId: assignedProjectId,
    userId: users.assignedCreator.id,
  });
  otherProjectId = (
    await createProject(superAdmin, { clientId, name: "HTTP Other Project" })
  ).projectId;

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
      "/projects",
      "/projects/new",
      `/projects/${assignedProjectId}`,
      "/admin/project-statuses",
    ]) {
      expect(await summary(p)).toBe("→/sign-in");
    }
  });

  it.each([
    ["superAdmin", "200", "200", "200"],
    ["projectsAll", "200", "200", FORBIDDEN],
    ["assignee", "200", FORBIDDEN, FORBIDDEN],
    ["statusAdmin", "200", FORBIDDEN, "200"],
    ["developer", FORBIDDEN, FORBIDDEN, FORBIDDEN],
  ] as const)(
    "%s: /projects %s, /projects/new %s, /admin/project-statuses %s",
    async (who, list, create, statuses) => {
      expect(await summary("/projects", cookies[who])).toBe(list);
      expect(await summary("/projects/new", cookies[who])).toBe(create);
      expect(await summary("/admin/project-statuses", cookies[who])).toBe(
        statuses,
      );
    },
  );

  it("project detail: in scope 200, out of scope and unknown 404", async () => {
    expect(
      await summary(`/projects/${assignedProjectId}`, cookies.assignee),
    ).toBe("200");
    expect(await summary(`/projects/${otherProjectId}`, cookies.assignee)).toBe(
      "404",
    );
    expect(await summary(`/projects/${randomUUID()}`, cookies.superAdmin)).toBe(
      "404",
    );
    expect(await summary("/projects/not-a-uuid", cookies.superAdmin)).toBe(
      "404",
    );
    expect(await summary("/projects?view=board", cookies.assignee)).toBe("200");
  });
});

describe("protected data never reaches the browser", () => {
  const TABS = (id: string) => [
    `/projects/${id}`,
    `/projects/${id}?tab=team`,
    `/projects/${id}?tab=notes`,
    `/projects/${id}?tab=links`,
    `/projects/${id}?tab=pricing`,
    `/projects/${id}?tab=activity`,
  ];

  it("an assignee without client or field access sees no client, internal notes or pricing", async () => {
    for (const p of [
      "/projects",
      "/projects?view=board",
      `/projects?q=${encodeURIComponent("HTTP Hidden")}`,
      ...TABS(assignedProjectId),
    ]) {
      const body = await html(p, cookies.assignee);
      expect(body, p).not.toContain(CLIENT_NAME);
      expect(body, p).not.toContain(INTERNAL);
      expect(body, p).not.toContain(AMOUNT);
      expect(body, p).not.toContain("48,213.77");
    }
  });

  it("Super Admin sees them", async () => {
    expect(
      await html(`/projects/${assignedProjectId}`, cookies.superAdmin),
    ).toContain(CLIENT_NAME);
    expect(
      await html(
        `/projects/${assignedProjectId}?tab=notes`,
        cookies.superAdmin,
      ),
    ).toContain(INTERNAL);
    expect(
      await html(
        `/projects/${assignedProjectId}?tab=pricing`,
        cookies.superAdmin,
      ),
    ).toContain("48,213.77");
  });

  it("Markdown is rendered without raw HTML, unsafe links or loaded images", async () => {
    const body = await html(
      `/projects/${assignedProjectId}`,
      cookies.superAdmin,
    );
    expect(body).not.toContain("<script>window.__x");
    expect(body).not.toMatch(/href="javascript:/i);
    expect(body).toContain('href="https://example.test/ok"');
    expect(body).not.toMatch(/<img[^>]+tracker\.example\.test/);
  });
});

describe("changes apply on the next request", () => {
  it("revoking projects.view takes effect without signing out", async () => {
    expect(await summary("/projects", cookies.assignee)).toBe("200");
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, assigneeRoleId),
          eq(rolePermission.permissionKey, "projects.view_activity"),
        ),
      );
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, assigneeRoleId),
          eq(rolePermission.permissionKey, "projects.view"),
        ),
      );
    expect(await summary("/projects", cookies.assignee)).toBe(FORBIDDEN);
    expect(
      await summary(`/projects/${assignedProjectId}`, cookies.assignee),
    ).toBe(FORBIDDEN);
  });

  it("disabling the Projects module blocks Super Admin too", async () => {
    await setModuleEnabled(superAdmin, {
      moduleKey: "projects",
      enabled: false,
    });
    try {
      expect(await summary("/projects", cookies.superAdmin)).toBe(FORBIDDEN);
      expect(
        await summary(`/projects/${assignedProjectId}`, cookies.superAdmin),
      ).toBe(FORBIDDEN);
      expect(await summary("/admin/project-statuses", cookies.superAdmin)).toBe(
        FORBIDDEN,
      );
    } finally {
      await setModuleEnabled(superAdmin, {
        moduleKey: "projects",
        enabled: true,
      });
    }
    expect(await summary("/projects", cookies.superAdmin)).toBe("200");
  });
});

describe("new projects need client ownership or All client scope (review M1)", () => {
  const newProjectLink = () => `/projects/new?clientId=${hiddenClientId}`;

  it("a client reached through an assignment shows no New project button and is not offered", async () => {
    const page = await html(
      `/clients/${hiddenClientId}?tab=projects`,
      cookies.assignedCreator,
    );
    expect(page).toContain(CLIENT_NAME);
    expect(page).toContain("HTTP Assigned Project");
    expect(page).not.toContain(newProjectLink());

    // The form is reachable (projects.create) but never offers the client,
    // even when it is requested in the URL.
    const form = await html(newProjectLink(), cookies.assignedCreator);
    expect(form).not.toContain(CLIENT_NAME);
    expect(form).toContain(
      "There is no active client you can create projects for.",
    );
  });

  it("All client scope keeps the button and the option", async () => {
    const page = await html(
      `/clients/${hiddenClientId}?tab=projects`,
      cookies.projectsAll,
    );
    expect(page).toContain(newProjectLink());
    expect(await html(newProjectLink(), cookies.projectsAll)).toContain(
      CLIENT_NAME,
    );
  });
});
