// Timesheets over real HTTP, against the production build on chronexa_test
// (TS6–TS7): page access by permission and module for /timesheets,
// /timesheets/reports and /timesheets/entries/[entryId]; out-of-scope and
// unknown entries are 404; hidden projects, clients, notes and billing
// figures never reach the browser (HTML or RSC payload), also through URL
// filters; historical own entries show a restricted project; the project,
// task and dashboard integrations follow timesheets.view, the module
// switches and the reports permission.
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
import { createProject } from "@/server/modules/projects/project-service";
import { createTask } from "@/server/modules/tasks/task-service";
import { setBillingDefault } from "@/server/modules/timesheets/budget-service";
import { createEntry } from "@/server/modules/timesheets/entry-service";
import { addDays, companyToday } from "@/lib/company-time";
import { actorOf } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
} from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { DEFAULT_CLIENT_IP, baseUrl, html, signIn, summary } from "./client";

type Who = "superAdmin" | "member" | "lead" | "noTime";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let memberRoleId: string;
let projectId: string;
let hiddenProjectId: string;
let leftProjectId: string;
let taskId: string;
let memberEntryId: string;
let historicalEntryId: string;
let leadEntryId: string;

const HIDDEN_CLIENT = "HTTP Time Hidden Client 7d2c";
const HIDDEN_PROJECT = "HTTP Time Hidden Project 91ab";
const LEFT_PROJECT = "HTTP Time Left Project 3f0e";
const LEAD_NOTE = "Synthetic lead note 6b1d";
// A distinctive billable figure: 7:17 h entry, 2:03 h billable.
const BILLABLE_TEXT = "2:03 h";
const FORBIDDEN = "→/forbidden";

async function raw(
  path: string,
  cookie: string,
  rsc = false,
): Promise<{ status: number; body: string }> {
  const r = await fetch(baseUrl() + path, {
    headers: {
      "x-forwarded-for": DEFAULT_CLIENT_IP,
      cookie,
      ...(rsc ? { rsc: "1" } : {}),
    },
    redirect: "manual",
  });
  return { status: r.status, body: await r.text() };
}

/** Text a member (own time, no billing, no clients) must never receive. */
function memberLeaks(body: string): string[] {
  return [
    HIDDEN_CLIENT,
    HIDDEN_PROJECT,
    LEFT_PROJECT,
    LEAD_NOTE,
    BILLABLE_TEXT,
  ].filter((t) => body.includes(t));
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

async function employee(roleKey: string, name: string) {
  const u = await createEmployee(roleKey, { name });
  await withPassword(u);
  return u;
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();

  const sa = await createUser("HTTP Time Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;

  // Plain employee: own projects and tasks, own time; no billing, no clients.
  const memberRole = await createRoleWithGrants("http_time_member", [
    ["projects.view", "assigned"],
    ["tasks.view", "assigned"],
    ["timesheets.view", "own"],
    ["timesheets.create", "own"],
    ["timesheets.update", "own"],
    ["timesheets.void", "own"],
  ]);
  memberRoleId = memberRole.id;
  users.member = await employee("http_time_member", "HTTP Time Member");

  // Team lead: everything visible, reports and billing Edit.
  await createRoleWithGrants("http_time_lead", [
    ["clients.view", "all"],
    ["projects.view", "all"],
    ["tasks.view", "all"],
    ["timesheets.view", "all"],
    ["timesheets.create", "all"],
    ["timesheets.update", "all"],
    ["timesheets.void", "all"],
    ["timesheets.view_activity", "all"],
    ["timesheets.view_reports", null],
    ["timesheets.plan_hours", null],
    ["timesheets.fields.billing.edit", null],
  ]);
  users.lead = await employee("http_time_lead", "HTTP Time Lead");

  // Projects only: no timesheets permission at all.
  await createRoleWithGrants("http_time_projects_only", [
    ["projects.view", "all"],
  ]);
  users.noTime = await employee(
    "http_time_projects_only",
    "HTTP Time Projects Only",
  );

  superAdmin = await actorOf(sa.id);
  const { clientId } = await createClient(superAdmin, {
    type: "company",
    name: HIDDEN_CLIENT,
  });
  projectId = (
    await createProject(superAdmin, { clientId, name: "HTTP Time Project" })
  ).projectId;
  hiddenProjectId = (
    await createProject(superAdmin, { clientId, name: HIDDEN_PROJECT })
  ).projectId;
  leftProjectId = (
    await createProject(superAdmin, { clientId, name: LEFT_PROJECT })
  ).projectId;
  for (const p of [projectId, leftProjectId])
    await addAssignment(superAdmin, { projectId: p, userId: users.member.id });
  await addAssignment(superAdmin, { projectId, userId: users.lead.id });
  await addAssignment(superAdmin, {
    projectId: hiddenProjectId,
    userId: users.lead.id,
  });
  taskId = (
    await createTask(superAdmin, {
      projectId,
      name: "HTTP Time Task",
      ownerUserId: users.member.id,
    })
  ).taskId;

  const yesterday = addDays(companyToday(), -1);
  const member = await actorOf(users.member.id);
  const lead = await actorOf(users.lead.id);
  memberEntryId = (
    await createEntry(member, {
      requestId: randomUUID(),
      projectId,
      taskId,
      workDate: yesterday,
      mode: "duration",
      duration: 90,
    })
  ).entryId;
  historicalEntryId = (
    await createEntry(member, {
      requestId: randomUUID(),
      projectId: leftProjectId,
      workDate: yesterday,
      mode: "duration",
      duration: 45,
    })
  ).entryId;
  leadEntryId = (
    await createEntry(lead, {
      requestId: randomUUID(),
      projectId: hiddenProjectId,
      workDate: yesterday,
      mode: "duration",
      duration: 437,
      billableMinutes: 123,
      description: LEAD_NOTE,
    })
  ).entryId;
  // The member leaves the second project: their entry stays visible to
  // them, with the project restricted.
  await pool.query(
    "update project_assignment set removed_at = now() where project_id = $1 and user_id = $2",
    [leftProjectId, users.member.id],
  );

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

const PAGES = () => [
  "/timesheets",
  "/timesheets?view=all",
  "/timesheets/reports",
  "/timesheets/reports?report=team",
  `/timesheets/entries/${memberEntryId}`,
];

describe("page access", () => {
  it("anonymous visitors are sent to sign-in", async () => {
    for (const p of PAGES()) expect(await summary(p), p).toBe("→/sign-in");
  });

  it("without timesheets.view every page is refused before streaming, with no time data (HTML and RSC)", async () => {
    for (const p of PAGES()) {
      expect(await summary(p, cookies.noTime), p).toBe(FORBIDDEN);
      const page = await raw(p, cookies.noTime);
      expect(page.status, p).not.toBe(200);
      expect(memberLeaks(page.body), p).toEqual([]);
      expect(
        memberLeaks((await raw(p, cookies.noTime, true)).body),
        `${p} RSC`,
      ).toEqual([]);
    }
  });

  it("a member opens every page; the team report falls back to their own report", async () => {
    for (const p of PAGES())
      expect(await summary(p, cookies.member), p).toBe("200");
    const reports = await html(
      "/timesheets/reports?report=team",
      cookies.member,
    );
    expect(reports).not.toContain("Team week");
  });

  it("entry detail: own 200, out of scope and unknown 404, malformed 404", async () => {
    expect(
      await summary(`/timesheets/entries/${leadEntryId}`, cookies.member),
    ).toBe("404");
    expect(
      await summary(`/timesheets/entries/${randomUUID()}`, cookies.superAdmin),
    ).toBe("404");
    expect(
      await summary("/timesheets/entries/not-a-uuid", cookies.superAdmin),
    ).toBe("404");
    const page = await raw(
      `/timesheets/entries/${leadEntryId}`,
      cookies.member,
    );
    expect(memberLeaks(page.body)).toEqual([]);
    expect(
      memberLeaks(
        (await raw(`/timesheets/entries/${leadEntryId}`, cookies.member, true))
          .body,
      ),
    ).toEqual([]);
  });
});

describe("protected data never reaches the browser", () => {
  it("a member sees no hidden project, client, note or billing figure, also through URL filters", async () => {
    for (const p of [
      "/timesheets",
      "/timesheets?view=all",
      `/timesheets?view=all&project=${hiddenProjectId}`,
      `/timesheets?view=all&project=${hiddenProjectId}&task=${taskId}`,
      `/timesheets?view=all&employee=${users.lead.id}`,
      `/timesheets?view=all&billing=billable`,
      `/timesheets/reports?report=project&project=${hiddenProjectId}`,
      `/timesheets/entries/${memberEntryId}`,
      `/timesheets/entries/${historicalEntryId}`,
      `/projects/${projectId}?tab=time`,
      `/tasks/${taskId}?tab=time`,
      "/dashboard",
    ]) {
      const body = await html(p, cookies.member);
      expect(memberLeaks(body), p).toEqual([]);
      expect(
        memberLeaks((await raw(p, cookies.member, true)).body),
        `${p} RSC`,
      ).toEqual([]);
    }
  });

  it("a historical own entry stays visible with its project restricted", async () => {
    const body = await html(
      `/timesheets/entries/${historicalEntryId}`,
      cookies.member,
    );
    expect(body).toContain("Restricted project");
    expect(body).not.toContain(LEFT_PROJECT);
    expect(body).not.toContain(leftProjectId);
  });

  it("the lead sees the billing figures, the note and the team report", async () => {
    const detail = await html(
      `/timesheets/entries/${leadEntryId}`,
      cookies.lead,
    );
    expect(detail).toContain(BILLABLE_TEXT);
    expect(detail).toContain(LEAD_NOTE);
    // The entries are dated yesterday, which is last week on a Sunday.
    const yesterday = addDays(companyToday(), -1);
    const team = await html(
      `/timesheets/reports?report=team&week=${yesterday}`,
      cookies.lead,
    );
    expect(team).toContain("HTTP Time Member");
  });
});

describe("integrations", () => {
  it("the project and task Time tabs need timesheets.view", async () => {
    expect(
      await html(`/projects/${projectId}?tab=time`, cookies.member),
    ).toContain("Project-level (no task)");
    expect(await html(`/tasks/${taskId}?tab=time`, cookies.member)).toContain(
      "With subtasks",
    );
    expect(
      await html(`/projects/${projectId}?tab=time`, cookies.noTime),
    ).not.toContain("Project-level (no task)");
  });

  it("a project opens for time history without billing Read, and only billing Read shows billing history", async () => {
    await setBillingDefault(superAdmin, {
      projectId,
      expectedVersion: null,
      billableByDefault: false,
    });
    const base = [
      ["projects.view", "assigned"],
      ["timesheets.view", "assigned"],
      ["timesheets.view_activity", "own"],
    ] as const;
    for (const [key, billing] of [
      ["none", []],
      ["read", [["timesheets.fields.billing.read", null]]],
      ["edit", [["timesheets.fields.billing.edit", null]]],
    ] as const) {
      const role = `http_time_history_${key}`;
      await createRoleWithGrants(role, [...base, ...billing]);
      const u = await employee(role, `HTTP Time History ${key}`);
      await addAssignment(superAdmin, { projectId, userId: u.id });
      const cookie = await signIn(u.email, password);
      expect(await html(`/projects/${projectId}`, cookie), key).toContain(
        "HTTP Time Project",
      );
      // The HTML also holds the data sent to client components.
      const time = await html(`/projects/${projectId}?tab=time`, cookie);
      expect(time).toContain("Planned hours history");
      expect(time.includes("Billing default history")).toBe(key !== "none");
      if (key === "none") expect(time).not.toContain("billableByDefault");
    }
  });

  it("dashboard: my time for every viewer, team time only with reports at a scope wider than Own", async () => {
    const member = await html("/dashboard", cookies.member);
    expect(member).toContain("My time");
    expect(member).not.toContain("Team time this week");
    expect(await html("/dashboard", cookies.lead)).toContain(
      "Team time this week",
    );
    expect(await html("/dashboard", cookies.noTime)).not.toContain("My time");
  });

  it("disabling Tasks keeps project-level time; disabling Timesheets removes every time page and section", async () => {
    await setModuleEnabled(superAdmin, { moduleKey: "tasks", enabled: false });
    try {
      expect(await summary("/timesheets", cookies.superAdmin)).toBe("200");
      const project = await html(
        `/projects/${projectId}?tab=time`,
        cookies.superAdmin,
      );
      expect(project).toContain("Project-level (no task)");
      expect(project).toContain("Task figures are not available");
    } finally {
      await setModuleEnabled(superAdmin, { moduleKey: "tasks", enabled: true });
    }
    await setModuleEnabled(superAdmin, {
      moduleKey: "timesheets",
      enabled: false,
    });
    try {
      for (const p of PAGES())
        expect(await summary(p, cookies.superAdmin), p).toBe(FORBIDDEN);
      expect(
        await html(`/projects/${projectId}?tab=time`, cookies.superAdmin),
      ).not.toContain("Project-level (no task)");
      expect(await html("/dashboard", cookies.superAdmin)).not.toContain(
        "My time",
      );
    } finally {
      await setModuleEnabled(superAdmin, {
        moduleKey: "timesheets",
        enabled: true,
      });
    }
    expect(await summary("/timesheets", cookies.superAdmin)).toBe("200");
  });

  it("revoking timesheets.view takes effect without signing out", async () => {
    expect(await summary("/timesheets", cookies.member)).toBe("200");
    for (const key of [
      "timesheets.create",
      "timesheets.update",
      "timesheets.void",
      "timesheets.view",
    ]) {
      await db
        .delete(rolePermission)
        .where(
          and(
            eq(rolePermission.roleId, memberRoleId),
            eq(rolePermission.permissionKey, key),
          ),
        );
    }
    for (const p of PAGES())
      expect(await summary(p, cookies.member), p).toBe(FORBIDDEN);
  });
});
