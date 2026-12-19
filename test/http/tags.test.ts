// Tags over real HTTP, against the production build on chronexa_test (ZT12):
// access to every /tags page by permission and module; unknown and
// out-of-scope tags are 404; customers, notes, amounts, colleagues and hidden
// projects never reach the browser (HTML or RSC payload), also through URL
// filters; own commissions of a project the employee has left; archived
// projects and clients are read-only; project, task and dashboard integration;
// revoked permissions stop pages and Server Actions in the same session.
//
// Synthetic data only; passwords are random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hashPassword } from "better-auth/crypto";
import { and, eq, like } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account } from "@/db/schema";
import { companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { rolePermission } from "@/server/modules/access/schema";
import {
  archiveClient,
  createClient,
} from "@/server/modules/clients/client-service";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import { createProject } from "@/server/modules/projects/project-service";
import { makeZohoApp } from "@/server/modules/projects/tests/helpers";
import { addRate } from "@/server/modules/tags/rule-service";
import { changeTagStatus } from "@/server/modules/tags/status-service";
import { createTag } from "@/server/modules/tags/tag-service";
import { countOf, tagSnapshot } from "@/server/modules/tags/tests/helpers";
import {
  archiveProject,
  completeProject,
  completeTask,
  removeFromTeamSql,
} from "@/server/modules/tasks/tests/helpers";
import { createTask } from "@/server/modules/tasks/task-service";
import { actorOf } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
} from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { DEFAULT_CLIENT_IP, baseUrl, html, signIn, summary } from "./client";

type Who =
  | "superAdmin"
  | "lead"
  | "viewer"
  | "developer"
  | "colleague"
  | "noTags";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let leadRoleId: string;
let projectId: string;
let hiddenProjectId: string;
let archivedProjectId: string;
let taskId: string;
let tagId: string;
let pendingId: string;
let taskTagId: string;
let hiddenTagId: string;
let archivedTagId: string;

const FORBIDDEN = "→/forbidden";
const CLIENT = "HTTP Tags Client 6d20";
const HIDDEN_PROJECT = "HTTP Tags Hidden Project 91ac";
const HIDDEN_APP = "HTTP Tags Hidden App 77fe";
const COLLEAGUE = "HTTP Tags Colleague 3b8d";
const CUSTOMER = "customer-5a1c@example.test";
const HIDDEN_CUSTOMER = "customer-e94f@example.test";
const NOTE = "Synthetic tag note 0c4e";
const HIDDEN_NOTE = "Synthetic hidden note d17b";
// One developer, and a hidden one shared by two.
const RATE = "51.51";
const HIDDEN_RATE = "73.74";
const HIDDEN_SHARE = "36.87";

async function raw(path: string, cookie: string, rsc = false) {
  const r = await fetch(baseUrl() + path, {
    headers: {
      "x-forwarded-for": DEFAULT_CLIENT_IP,
      cookie,
      ...(rsc ? { rsc: "1" } : {}),
    },
    redirect: "manual",
  });
  return r.text();
}

/** Which of `texts` the page sends, as HTML or as RSC payload. */
async function leaks(path: string, who: Who, texts: readonly string[]) {
  const bodies = [
    await raw(path, cookies[who]),
    await raw(path, cookies[who], true),
  ];
  return texts.filter((t) => bodies.some((b) => b.includes(t)));
}

async function withPassword(u: { id: string }) {
  await db.insert(account).values({
    id: randomUUID(),
    accountId: u.id,
    providerId: "credential",
    userId: u.id,
    password: await hashPassword(password),
  });
}

async function employee(
  who: Who,
  grants: ReadonlyArray<readonly [string, Scope | null]>,
  name = `HTTP Tags ${who}`,
) {
  const role = await createRoleWithGrants(
    `http_tags_${who.toLowerCase()}`,
    grants,
  );
  users[who] = await createEmployee(role.key, { name });
  await withPassword(users[who]);
  return role.id;
}

/** Calls a Tags Server Action as the browser does; returns its ActionResult. */
async function action(name: string, input: unknown, who: Who) {
  const manifest = JSON.parse(
    await readFile(".next/server/server-reference-manifest.json", "utf8"),
  ) as {
    node: Record<string, { filename?: string; exportedName?: string }>;
  };
  const id = Object.keys(manifest.node).find(
    (k) =>
      manifest.node[k].exportedName === name &&
      manifest.node[k].filename === "server/modules/tags/actions.ts",
  );
  if (!id) throw new Error(`No Server Action ${name} in the build`);
  const r = await fetch(`${baseUrl()}/tags`, {
    method: "POST",
    headers: {
      accept: "text/x-component",
      "content-type": "text/plain;charset=UTF-8",
      "next-action": id,
      origin: baseUrl(),
      "x-forwarded-for": DEFAULT_CLIENT_IP,
      cookie: cookies[who],
    },
    body: JSON.stringify([input]),
    redirect: "manual",
  });
  const result = /\{"ok":[^\n]*\}/.exec(await r.text());
  if (!result) throw new Error(`${name} → ${r.status} without a result`);
  return JSON.parse(result[0]) as { ok: boolean; code?: string };
}

/**
 * Creates a tag. The fixtures share one client, so a later tag for the same
 * application gives the same_client warning, confirmed here like in the form.
 */
async function tag(
  project: string,
  zohoApplicationId: string,
  over: Record<string, unknown> = {},
) {
  const input = {
    requestId: randomUUID(),
    projectId: project,
    customerEmail: `${randomUUID()}@example.test`,
    zohoApplicationId,
    requestedOn: "2026-02-10",
    ...over,
  };
  let r = await createTag(superAdmin, input);
  if (r.needsConfirmation && r.warnings.every((w) => w === "same_client")) {
    r = await createTag(superAdmin, {
      ...input,
      confirmationToken: r.confirmationToken,
    });
  }
  if (!r.tagId) {
    throw new Error(
      `Fixture tag was not created; warnings: ${r.warnings.join(", ") || "none"}`,
    );
  }
  return r.tagId;
}

const markTagged = (id: string) =>
  changeTagStatus(superAdmin, {
    tagId: id,
    expectedVersion: 1,
    status: "tagged",
    // In this month, so the dashboard counts it.
    effectiveOn: companyToday(),
  });

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();

  const sa = await createUser("HTTP Tags Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;

  leadRoleId = await employee("lead", [
    ["projects.view", "assigned"],
    ["tasks.view", "assigned"],
    ["tags.view", "assigned"],
    ["tags.create", "assigned"],
    ["tags.update", "assigned"],
    ["tags.change_status", "assigned"],
    ["tags.view_reports", null],
    ["tags.fields.customer.edit", null],
    ["tags.fields.notes.read", null],
    ["tags.fields.developers.edit", null],
    ["tags.fields.commissions.read", null],
  ]);
  // Every tag, but not one protected value.
  await employee("viewer", [
    ["projects.view", "all"],
    ["tasks.view", "all"],
    ["tags.view", "all"],
    ["tags.view_activity", "all"],
    ["tags.view_reports", null],
  ]);
  await employee("developer", [
    ["projects.view", "assigned"],
    ["tags.view_own_commissions", null],
  ]);
  await employee("colleague", [], COLLEAGUE);
  await employee("noTags", [
    ["projects.view", "all"],
    ["tasks.view", "all"],
  ]);

  await setModuleEnabled(await actorOf(sa.id), {
    moduleKey: "tags",
    enabled: true,
  });
  superAdmin = await actorOf(sa.id);
  const { clientId } = await createClient(superAdmin, {
    type: "company",
    name: CLIENT,
  });
  const project = async (name: string) =>
    (await createProject(superAdmin, { clientId, name })).projectId;
  projectId = await project("HTTP Tags Project");
  hiddenProjectId = await project(HIDDEN_PROJECT);
  archivedProjectId = await project("HTTP Tags Archived");
  const assign = (p: string, who: Who) =>
    addAssignment(superAdmin, { projectId: p, userId: users[who].id });
  await assign(projectId, "lead");
  await assign(projectId, "developer");
  await assign(hiddenProjectId, "developer");
  await assign(hiddenProjectId, "colleague");
  taskId = (
    await createTask(superAdmin, {
      projectId,
      name: "HTTP Tags Task",
      ownerUserId: users.lead.id,
    })
  ).taskId;

  const app = await makeZohoApp(superAdmin, "HTTP Tags App");
  const hiddenApp = await makeZohoApp(superAdmin, HIDDEN_APP);
  const rate = (zohoApplicationId: string | null, amount: string) =>
    addRate(superAdmin, {
      zohoApplicationId,
      amount,
      effectiveFrom: "2026-01-01",
    });
  await rate(null, RATE);
  await rate(hiddenApp, HIDDEN_RATE);

  tagId = await tag(projectId, app, {
    customerEmail: CUSTOMER,
    notes: NOTE,
    developerUserIds: [users.developer.id],
  });
  await markTagged(tagId);
  pendingId = await tag(projectId, app);
  taskTagId = await tag(projectId, app, { taskId });
  hiddenTagId = await tag(hiddenProjectId, hiddenApp, {
    customerEmail: HIDDEN_CUSTOMER,
    notes: HIDDEN_NOTE,
    developerUserIds: [users.developer.id, users.colleague.id],
  });
  await markTagged(hiddenTagId);
  // The developer has left the hidden project; their share stays theirs.
  await removeFromTeamSql(pool, hiddenProjectId, users.developer.id, sa.id);
  archivedTagId = await tag(archivedProjectId, app);
  // Only closed projects can be archived.
  await completeProject(pool, archivedProjectId);
  await archiveProject(pool, archivedProjectId);

  for (const who of Object.keys(users) as Who[])
    cookies[who] = await signIn(users[who].email, password);
});

const PAGES = () => [
  "/tags",
  `/tags/${tagId}`,
  "/tags/commissions",
  "/tags/reports",
  "/tags/reports?report=commissions",
  "/tags/rules",
];
const VALUES = [
  CUSTOMER,
  HIDDEN_CUSTOMER,
  NOTE,
  HIDDEN_NOTE,
  RATE,
  HIDDEN_RATE,
  HIDDEN_SHARE,
];

describe("page access", () => {
  it("anonymous visitors are sent to sign-in", async () => {
    for (const p of PAGES()) expect(await summary(p), p).toBe("→/sign-in");
  });

  it("without a Tags permission every page is refused, with no tag data", async () => {
    for (const p of PAGES()) {
      expect(await summary(p, cookies.noTags), p).toBe(FORBIDDEN);
      expect(await leaks(p, "noTags", VALUES), p).toEqual([]);
    }
    expect(await html("/dashboard", cookies.noTags)).not.toContain("/tags");
  });

  it("the Super Admin opens every page", async () => {
    for (const p of PAGES())
      expect(await summary(p, cookies.superAdmin), p).toBe("200");
  });

  it("each section needs its own permission, also by direct URL", async () => {
    for (const p of ["/tags/commissions", "/tags/rules"]) {
      expect(await summary(p, cookies.viewer), p).toBe(FORBIDDEN);
      expect(await leaks(p, "viewer", VALUES), p).toEqual([]);
    }
    for (const p of PAGES())
      expect(await summary(p, cookies.developer), p).toBe(
        p === "/tags/commissions" ? "200" : FORBIDDEN,
      );
    // Commissions Read shows the rates, without the forms.
    expect(await html("/tags/rules", cookies.lead)).not.toContain("Add rate");
    expect(await html("/tags/rules", cookies.superAdmin)).toContain("Add rate");
  });

  it("out of scope, unknown and malformed ids are 404", async () => {
    for (const [id, who] of [
      [hiddenTagId, "lead"],
      [randomUUID(), "superAdmin"],
      ["not-a-uuid", "superAdmin"],
    ] as const) {
      expect(await summary(`/tags/${id}`, cookies[who]), id).toBe("404");
    }
    expect(
      await leaks(`/tags/${hiddenTagId}`, "lead", [
        HIDDEN_CUSTOMER,
        HIDDEN_PROJECT,
        HIDDEN_NOTE,
      ]),
    ).toEqual([]);
  });
});

describe("protected data never reaches the browser", () => {
  it("a viewer without field groups gets no value on any page", async () => {
    for (const p of [
      "/tags",
      "/tags?customer=customer-5a1c",
      `/tags?developer=${users.developer.id}`,
      `/tags/${tagId}`,
      `/tags/${hiddenTagId}`,
      "/tags/reports",
      "/tags/reports?report=commissions",
      "/tags/reports?by=developer",
      "/tags/reports?by=client",
      "/dashboard",
    ]) {
      expect(await summary(p, cookies.viewer), p).toBe("200");
      expect(
        await leaks(p, "viewer", [
          // The searched text itself is in the URL, not in the data.
          ...VALUES,
          COLLEAGUE,
          CLIENT,
        ]),
        p,
      ).toEqual([]);
    }
    for (const p of [
      `/projects/${projectId}?tab=tags`,
      `/tasks/${taskId}?tab=tags`,
    ])
      expect(await leaks(p, "viewer", VALUES), p).toEqual([]);
    // Said, not shown as zero.
    const detail = await html(`/tags/${tagId}`, cookies.viewer);
    expect(detail).toContain("Restricted");
    expect(detail).toContain("You cannot see commission amounts");
    expect(detail).not.toContain("Disassociate");
  });

  it("a lead gets their project only, also through URL filters", async () => {
    expect(await html("/tags", cookies.lead)).toContain(CUSTOMER);
    for (const p of [
      "/tags",
      `/tags?project=${hiddenProjectId}`,
      `/tags?developer=${users.colleague.id}`,
      "/tags?customer=e94f",
      `/tags/${tagId}`,
      "/tags/reports?by=project",
      `/tags/reports?by=project&project=${hiddenProjectId}`,
      "/tags/reports?report=commissions&by=developer",
      `/tags/reports?report=commissions&developer=${users.colleague.id}`,
      `/projects/${projectId}?tab=tags`,
      `/tasks/${taskId}?tab=tags`,
      "/dashboard",
    ]) {
      expect(await summary(p, cookies.lead), p).toBe("200");
      expect(
        await leaks(p, "lead", [
          HIDDEN_CUSTOMER,
          HIDDEN_PROJECT,
          HIDDEN_NOTE,
          HIDDEN_RATE,
          HIDDEN_SHARE,
          COLLEAGUE,
          CLIENT,
        ]),
        p,
      ).toEqual([]);
    }
    const text = "not company figures";
    expect(await html("/tags/reports", cookies.lead)).toContain(text);
    expect(await html("/tags/reports", cookies.superAdmin)).not.toContain(text);
  });

  it("own commissions: a project the developer left shows date, type and amount only", async () => {
    const page = await html("/tags/commissions", cookies.developer);
    expect(page).toContain(`USD ${HIDDEN_SHARE}`);
    expect(page).toContain("Restricted project");
    expect(page).toContain("HTTP Tags Project");
    for (const p of ["/tags/commissions", "/dashboard"]) {
      expect(
        await leaks(p, "developer", [
          HIDDEN_PROJECT,
          hiddenProjectId,
          hiddenTagId,
          HIDDEN_APP,
          HIDDEN_CUSTOMER,
          HIDDEN_NOTE,
          HIDDEN_RATE,
          COLLEAGUE,
          users.colleague.id,
          CLIENT,
        ]),
        p,
      ).toEqual([]);
    }
    // 51.51 + 36.87 this month.
    expect(await html("/dashboard", cookies.developer)).toContain("USD 88.38");
    expect(await html("/dashboard", cookies.developer)).not.toContain(
      "Open pending tags",
    );
  });
});

describe("integrations", () => {
  it("project and task tabs and the dashboard follow tags.view", async () => {
    const tab = `/projects/${projectId}?tab=tags`;
    expect(await html(tab, cookies.lead)).toContain(CUSTOMER);
    expect(await html(tab, cookies.lead)).toContain("New tag");
    expect(await html(tab, cookies.viewer)).not.toContain("New tag");
    expect(await leaks(tab, "noTags", [...VALUES, "/tags/"])).toEqual([]);
    const task = await html(`/tasks/${taskId}?tab=tags`, cookies.superAdmin);
    expect(task).toContain(`/tags/${taskTagId}`);
    expect(task).not.toContain(`/tags/${pendingId}`);
    expect(await html("/dashboard", cookies.viewer)).toContain(
      "Open pending tags",
    );
  });

  it("an archived project is read-only", async () => {
    const detail = await html(`/tags/${archivedTagId}`, cookies.superAdmin);
    expect(detail).toContain("so its tags are read-only");
    for (const action of ["Mark as tagged", "Reject"])
      expect(detail, action).not.toContain(action);
    const tab = await html(
      `/projects/${archivedProjectId}?tab=tags`,
      cookies.superAdmin,
    );
    expect(tab).toContain("tags are read-only here");
    expect(tab).not.toContain("New tag");
  });

  it("an archived client makes the project's and the task's tab read-only", async () => {
    const { clientId } = await createClient(superAdmin, {
      type: "company",
      name: "HTTP Tags Archived Client",
    });
    const { projectId: project } = await createProject(superAdmin, {
      clientId,
      name: "HTTP Tags Client Archived",
    });
    const { taskId: task } = await createTask(superAdmin, {
      projectId: project,
      name: "HTTP Tags Client Archived Task",
      ownerUserId: users.superAdmin.id,
    });
    const tabs = [`/projects/${project}?tab=tags`, `/tasks/${task}?tab=tags`];
    for (const p of tabs)
      expect(await html(p, cookies.superAdmin), p).not.toContain(
        "tags are read-only here",
      );
    await completeTask(pool, task);
    await completeProject(pool, project);
    await archiveClient(superAdmin, { clientId, expectedVersion: 1 });
    for (const p of tabs) {
      const tab = await html(p, cookies.superAdmin);
      expect(tab, p).toContain("tags are read-only here");
      expect(tab, p).not.toContain("New tag");
    }
  });

  it("with Tasks disabled, other tags work and task-linked ones are hidden", async () => {
    await setModuleEnabled(superAdmin, { moduleKey: "tasks", enabled: false });
    try {
      expect(await summary(`/tags/${taskTagId}`, cookies.superAdmin)).toBe(
        "404",
      );
      for (const p of PAGES())
        expect(await summary(p, cookies.superAdmin), p).toBe("200");
      expect(await html("/tags", cookies.superAdmin)).toContain(
        "such tags are hidden from everyone",
      );
    } finally {
      await setModuleEnabled(superAdmin, { moduleKey: "tasks", enabled: true });
    }
    expect(await summary(`/tags/${taskTagId}`, cookies.superAdmin)).toBe("200");
  });

  it("disabling Tags removes every page, tab and widget, and keeps the data", async () => {
    await setModuleEnabled(superAdmin, { moduleKey: "tags", enabled: false });
    try {
      for (const p of PAGES()) {
        expect(await summary(p, cookies.superAdmin), p).toBe(FORBIDDEN);
        expect(await summary(p, cookies.developer), p).toBe(FORBIDDEN);
      }
      for (const p of [
        `/projects/${projectId}?tab=tags`,
        `/tasks/${taskId}?tab=tags`,
        "/dashboard",
      ])
        expect(
          await leaks(p, "superAdmin", [
            CUSTOMER,
            "Open pending tags",
            "/tags/",
          ]),
          p,
        ).toEqual([]);
    } finally {
      await setModuleEnabled(superAdmin, { moduleKey: "tags", enabled: true });
    }
    expect(await html(`/tags/${tagId}`, cookies.superAdmin)).toContain(
      CUSTOMER,
    );
  });

  // Last: the lead has no Tags permission afterwards.
  it("revoking the Tags permissions stops reads and writes without signing out", async () => {
    const reject = (id: string) => ({
      tagId: id,
      expectedVersion: 1,
      status: "rejected",
      effectiveOn: companyToday(),
      reason: "Synthetic rejection",
    });
    // The same session reads and writes before the revocation.
    expect(await summary("/tags", cookies.lead)).toBe("200");
    expect(await action("searchTagProjectsAction", {}, "lead")).toMatchObject({
      ok: true,
    });
    expect(
      await action("changeTagStatusAction", reject(pendingId), "lead"),
    ).toMatchObject({ ok: true });

    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, leadRoleId),
          like(rolePermission.permissionKey, "tags.%"),
        ),
      );

    for (const p of PAGES()) {
      expect(await summary(p, cookies.lead), p).toBe(FORBIDDEN);
      expect(await leaks(p, "lead", VALUES), p).toEqual([]);
    }
    for (const p of [
      `/projects/${projectId}?tab=tags`,
      `/tasks/${taskId}?tab=tags`,
    ]) {
      expect(await summary(p, cookies.lead), p).toBe("200");
      expect(await leaks(p, "lead", [...VALUES, "/tags/"]), p).toEqual([]);
    }

    const before = [await tagSnapshot(taskTagId), await countOf("tag")];
    for (const [name, input] of [
      ["searchTagProjectsAction", {}],
      ["changeTagStatusAction", reject(taskTagId)],
      [
        "updateTagAction",
        {
          tagId: taskTagId,
          expectedVersion: 1,
          customerEmail: "revoked@example.test",
        },
      ],
      [
        "createTagAction",
        {
          requestId: randomUUID(),
          projectId,
          customerEmail: "revoked@example.test",
          zohoApplicationId: randomUUID(),
          requestedOn: "2026-02-10",
        },
      ],
    ] as const)
      expect(await action(name, input, "lead"), name).toMatchObject({
        ok: false,
        code: "FORBIDDEN",
      });
    expect([await tagSnapshot(taskTagId), await countOf("tag")]).toEqual(
      before,
    );
  });
});
