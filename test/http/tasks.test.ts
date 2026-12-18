// Tasks & milestones over real HTTP, against the production build on
// chronexa_test (T11–T13): page access by role for /tasks and
// /tasks/[taskId]; out-of-scope and unknown tasks are 404; hidden clients,
// descriptions of hidden tasks and removed comment text never reach the
// browser; revoked grants and the Tasks module switch apply on the next
// request; the dashboard and the project page show tasks only with
// tasks.view.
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
import {
  addComment,
  removeComment,
} from "@/server/modules/tasks/comment-service";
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

type Who = "superAdmin" | "developer" | "member" | "viewer" | "noTasks";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let memberRoleId: string;
let projectId: string;
let memberTaskId: string;
let hiddenTaskId: string;
let viewerTaskId: string;

const CLIENT_NAME = "HTTP Tasks Hidden Client 4c1d";
const HIDDEN_DESCRIPTION = "Synthetic hidden task description 5e9a";
const REMOVED_COMMENT = "Synthetic removed comment 0b7e";
const FORBIDDEN = "→/forbidden";

/**
 * A raw GET (no redirects followed): the status and the whole body. With
 * `rsc`, asks for the React Server Component payload that client-side
 * navigation uses instead of the HTML.
 */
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

/** Text that only an authorised reader of the task pages may receive. */
function leaks(body: string): string[] {
  return [
    "HTTP Member Task",
    "HTTP Hidden Task",
    CLIENT_NAME,
    HIDDEN_DESCRIPTION,
    REMOVED_COMMENT,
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

  const sa = await createUser("HTTP Tasks Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;
  users.developer = await employee("developer", "HTTP Tasks Developer");

  // Team member: projects and tasks at Assigned, comments, no client access.
  const memberRole = await createRoleWithGrants("http_tasks_member", [
    ["projects.view", "assigned"],
    ["tasks.view", "own"],
    ["tasks.view_activity", "own"],
    ["tasks.comment", null],
    ["tasks.change_status", null],
  ]);
  memberRoleId = memberRole.id;
  users.member = await employee("http_tasks_member", "HTTP Tasks Member");

  // Narrow viewer: tasks.view at Own only, no optional task permission
  // (no comment, activity, status, assign or dependency permission).
  await createRoleWithGrants("http_tasks_viewer", [
    ["projects.view", "assigned"],
    ["tasks.view", "own"],
  ]);
  users.viewer = await employee("http_tasks_viewer", "HTTP Tasks Viewer");

  await createRoleWithGrants("http_projects_only", [["projects.view", "all"]]);
  users.noTasks = await employee("http_projects_only", "HTTP Projects Only");

  superAdmin = await actorOf(sa.id);
  const { clientId } = await createClient(superAdmin, {
    type: "company",
    name: CLIENT_NAME,
  });
  projectId = (
    await createProject(superAdmin, { clientId, name: "HTTP Tasks Project" })
  ).projectId;
  await addAssignment(superAdmin, { projectId, userId: users.member.id });
  await addAssignment(superAdmin, { projectId, userId: users.viewer.id });

  memberTaskId = (
    await createTask(superAdmin, {
      projectId,
      name: "HTTP Member Task",
      ownerUserId: users.member.id,
    })
  ).taskId;
  viewerTaskId = (
    await createTask(superAdmin, {
      projectId,
      name: "HTTP Viewer Task",
      ownerUserId: users.viewer.id,
    })
  ).taskId;
  hiddenTaskId = (
    await createTask(superAdmin, {
      projectId,
      name: "HTTP Hidden Task",
      description: HIDDEN_DESCRIPTION,
    })
  ).taskId;
  const { commentId } = await addComment(superAdmin, {
    taskId: memberTaskId,
    body: REMOVED_COMMENT,
  });
  await removeComment(superAdmin, { commentId, expectedVersion: 1 });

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
    for (const p of ["/tasks", `/tasks/${memberTaskId}`])
      expect(await summary(p)).toBe("→/sign-in");
  });

  it.each([
    ["superAdmin", "200"],
    ["member", "200"],
    ["noTasks", FORBIDDEN],
    ["developer", FORBIDDEN],
  ] as const)("%s: /tasks %s", async (who, list) => {
    expect(await summary("/tasks", cookies[who])).toBe(list);
    expect(await summary("/tasks?who=all&view=board", cookies[who])).toBe(list);
  });

  it("task detail: in scope 200, out of scope and unknown 404", async () => {
    expect(await summary(`/tasks/${memberTaskId}`, cookies.member)).toBe("200");
    expect(await summary(`/tasks/${hiddenTaskId}`, cookies.member)).toBe("404");
    expect(await summary(`/tasks/${randomUUID()}`, cookies.superAdmin)).toBe(
      "404",
    );
    expect(await summary("/tasks/not-a-uuid", cookies.superAdmin)).toBe("404");
  });
});

describe("task detail renders for every authorised viewer (regression: HTTP 500)", () => {
  // The page once called a function exported from a "use client" module,
  // which fails every authorised render in a production build.
  const TABS = [
    "",
    "?tab=overview",
    "?tab=subtasks",
    "?tab=dependencies",
    "?tab=comments",
    "?tab=history",
    "?tab=activity",
  ];

  it("Super Admin: every tab is 200", async () => {
    for (const tab of TABS) {
      expect(
        await summary(`/tasks/${memberTaskId}${tab}`, cookies.superAdmin),
        tab,
      ).toBe("200");
    }
  });

  it("a narrow viewer without optional task permissions: every tab is 200, other tasks 404", async () => {
    for (const tab of TABS) {
      const path = `/tasks/${viewerTaskId}${tab}`;
      expect(await summary(path, cookies.viewer), path).toBe("200");
      const body = await html(path, cookies.viewer);
      expect(body, path).toContain("HTTP Viewer Task");
      expect(body, path).not.toContain(CLIENT_NAME);
      expect(body, path).not.toContain("HTTP Hidden Task");
      expect(body, path).not.toContain(HIDDEN_DESCRIPTION);
    }
    expect(await summary(`/tasks/${memberTaskId}`, cookies.viewer)).toBe("404");
    expect(await summary(`/tasks/${hiddenTaskId}`, cookies.viewer)).toBe("404");
  });
});

describe("refusals are decided before anything is streamed", () => {
  it("refused and missing pages are real redirects and 404s with no task data (HTML and RSC payload)", async () => {
    const cases: [Who, string, string][] = [
      ["noTasks", "/tasks", FORBIDDEN],
      ["noTasks", "/tasks?who=all&view=board", FORBIDDEN],
      ["noTasks", `/tasks/${memberTaskId}`, FORBIDDEN],
      ["developer", "/tasks?who=all", FORBIDDEN],
      ["developer", `/tasks/${hiddenTaskId}`, FORBIDDEN],
      ["member", `/tasks/${hiddenTaskId}`, "404"],
      ["member", `/tasks/${hiddenTaskId}?tab=comments`, "404"],
    ];
    for (const [who, path, expected] of cases) {
      expect(await summary(path, cookies[who]), `${who} ${path}`).toBe(
        expected,
      );
      const page = await raw(path, cookies[who]);
      expect(page.status, `${who} ${path}`).not.toBe(200);
      expect(leaks(page.body), `${who} ${path}`).toEqual([]);
      // Client-side navigation payload: whatever its status, no task data.
      expect(
        leaks((await raw(path, cookies[who], true)).body),
        `${who} ${path} RSC`,
      ).toEqual([]);
    }
  });
});

describe("protected data never reaches the browser", () => {
  it("a member sees no hidden client, hidden task or removed comment text", async () => {
    for (const path of [
      "/tasks?who=all",
      "/tasks?who=all&view=board",
      `/tasks/${memberTaskId}`,
      `/tasks/${memberTaskId}?tab=comments`,
      `/tasks/${memberTaskId}?tab=activity`,
      `/projects/${projectId}?tab=tasks`,
      "/dashboard",
    ]) {
      const body = await html(path, cookies.member);
      expect(body, path).not.toContain(CLIENT_NAME);
      expect(body, path).not.toContain(HIDDEN_DESCRIPTION);
      expect(body, path).not.toContain("HTTP Hidden Task");
      expect(body, path).not.toContain(REMOVED_COMMENT);
      expect(body, path).not.toContain(users.superAdmin.email);
    }
  });

  it("Super Admin sees the hidden task, still without removed comment text", async () => {
    const list = await html("/tasks?who=all", cookies.superAdmin);
    expect(list).toContain("HTTP Hidden Task");
    const detail = await html(
      `/tasks/${memberTaskId}?tab=comments`,
      cookies.superAdmin,
    );
    expect(detail).not.toContain(REMOVED_COMMENT);
  });

  it("users without tasks.view get no Tasks tab or dashboard widget", async () => {
    const project = await html(`/projects/${projectId}`, cookies.noTasks);
    expect(project).not.toContain("HTTP Member Task");
    expect(project).not.toContain("Tasks &amp; milestones");
    const dash = await html("/dashboard", cookies.noTasks);
    expect(dash).not.toContain("My tasks");
  });
});

describe("changes apply on the next request", () => {
  it("disabling the Tasks module blocks Super Admin too", async () => {
    await setModuleEnabled(superAdmin, { moduleKey: "tasks", enabled: false });
    try {
      expect(await summary("/tasks", cookies.superAdmin)).toBe(FORBIDDEN);
      expect(await summary(`/tasks/${memberTaskId}`, cookies.superAdmin)).toBe(
        FORBIDDEN,
      );
      expect(
        await html(`/projects/${projectId}`, cookies.superAdmin),
      ).not.toContain("HTTP Member Task");
    } finally {
      await setModuleEnabled(superAdmin, { moduleKey: "tasks", enabled: true });
    }
    expect(await summary("/tasks", cookies.superAdmin)).toBe("200");
  });

  it("disabling Projects (and so Tasks) blocks every tasks page, Super Admin included", async () => {
    await setModuleEnabled(superAdmin, {
      moduleKey: "projects",
      enabled: false,
    });
    try {
      expect(await summary("/tasks", cookies.superAdmin)).toBe(FORBIDDEN);
      expect(await summary(`/tasks/${memberTaskId}`, cookies.superAdmin)).toBe(
        FORBIDDEN,
      );
      expect(await summary("/tasks", cookies.member)).toBe(FORBIDDEN);
    } finally {
      await setModuleEnabled(superAdmin, {
        moduleKey: "projects",
        enabled: true,
      });
    }
    expect(await summary("/tasks", cookies.superAdmin)).toBe("200");
  });

  it("revoking tasks.view takes effect without signing out", async () => {
    expect(await summary(`/tasks/${memberTaskId}`, cookies.member)).toBe("200");
    for (const key of [
      "tasks.view_activity",
      "tasks.comment",
      "tasks.change_status",
      "tasks.view",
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
    expect(await summary("/tasks", cookies.member)).toBe(FORBIDDEN);
    expect(await summary(`/tasks/${memberTaskId}`, cookies.member)).toBe(
      FORBIDDEN,
    );
  });
});
