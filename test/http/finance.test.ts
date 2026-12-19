// Finance over real HTTP, against the production build on chronexa_test
// (FN8): access to every /finance page by permission, field group and
// module; unknown and out-of-scope payments are 404; amounts, references,
// salaries and hidden projects never reach the browser (HTML or RSC
// payload), also through URL filters; archived projects are read-only; the
// project, task and dashboard integrations follow finance.view, the module
// switches and the reports permission; Finance works without Tasks and
// Timesheets.
//
// Synthetic data only; passwords are random per run and never printed.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { and, eq, like } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { db, pool } from "@/db";
import { account } from "@/db/schema";
import { addDays, companyToday } from "@/lib/company-time";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { rolePermission } from "@/server/modules/access/schema";
import { createClient } from "@/server/modules/clients/client-service";
import { syncCosts } from "@/server/modules/finance/cost-service";
import { recordPayment } from "@/server/modules/finance/ledger-service";
import { setTaskPrice } from "@/server/modules/finance/pricing-service";
import { addSalaryPeriod } from "@/server/modules/finance/salary-service";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import { setProjectPricing } from "@/server/modules/projects/pricing-service";
import { createProject } from "@/server/modules/projects/project-service";
import {
  archiveProject,
  completeProject,
} from "@/server/modules/tasks/tests/helpers";
import { createTask } from "@/server/modules/tasks/task-service";
import { createEntry } from "@/server/modules/timesheets/entry-service";
import { actorOf } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import {
  createEmployee,
  createRoleWithGrants,
  createUser,
} from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { DEFAULT_CLIENT_IP, baseUrl, html, signIn, summary } from "./client";

type Who = "superAdmin" | "member" | "viewer" | "noFinance";

const password = randomBytes(18).toString("base64url");
const users = {} as Record<Who, { id: string; email: string }>;
const cookies = {} as Record<Who, string>;
let superAdmin: Actor;
let memberRoleId: string;
let projectId: string;
let hiddenProjectId: string;
let archivedProjectId: string;
let taskId: string;
let paymentId: string;
let hiddenPaymentId: string;
let archivedPaymentId: string;

const FORBIDDEN = "→/forbidden";
const HIDDEN_CLIENT = "HTTP Finance Hidden Client 4c1e";
const HIDDEN_PROJECT = "HTTP Finance Hidden Project 8f2b";
// Distinctive amounts, as they are shown and as they are stored.
const PAID = ["5,151.51", "5151.51"];
const HIDDEN_PAID = ["7,373.73", "7373.73"];
const SALARY = ["4,242.42", "4242.42"];
const TASK_PRICE = ["6,161.61", "6161.61"];
const REFERENCE = "SYN-HTTP-REF-5d1a";
const NOTE = "Synthetic payment note 2e7c";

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

/** Which of `texts` the page sends, as HTML or as RSC payload. */
async function leaks(path: string, who: Who, texts: readonly string[]) {
  const bodies = [
    (await raw(path, cookies[who])).body,
    (await raw(path, cookies[who], true)).body,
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
) {
  const role = await createRoleWithGrants(
    `http_fin_${who.toLowerCase()}`,
    grants,
  );
  users[who] = await createEmployee(role.key, { name: `HTTP Finance ${who}` });
  await withPassword(users[who]);
  return role.id;
}

async function payment(project: string, amount: string, task?: string) {
  const r = await recordPayment(superAdmin, {
    requestId: randomUUID(),
    projectId: project,
    occurredOn: companyToday(),
    taskId: task ?? null,
    currencyCode: "USD",
    amount,
    usdRate: "1",
    settledAmount: null,
    marketplaceId: null,
    paymentMethodId: null,
    marketplaceFee: null,
    processingFee: null,
    transactionReference: `${REFERENCE}-${project}`,
    notes: NOTE,
    confirmationToken: null,
  });
  return r.transactionId!;
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();

  const sa = await createUser("HTTP Finance Super Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await withPassword(sa);
  users.superAdmin = sa;

  // Assigned projects with revenue, fees and reports; no costs, salaries,
  // references, clients or pricing.
  memberRoleId = await employee("member", [
    ["projects.view", "assigned"],
    ["tasks.view", "assigned"],
    ["finance.view", "assigned"],
    ["finance.view_reports", null],
    ["finance.fields.revenue.read", null],
    ["finance.fields.fees.read", null],
  ]);
  // Every project and its ledger, but not one value.
  await employee("viewer", [
    ["projects.view", "all"],
    ["tasks.view", "all"],
    ["finance.view", "all"],
    ["finance.view_activity", "all"],
  ]);
  await employee("noFinance", [
    ["projects.view", "all"],
    ["tasks.view", "all"],
  ]);

  await setModuleEnabled(await actorOf(sa.id), {
    moduleKey: "finance",
    enabled: true,
  });
  superAdmin = await actorOf(sa.id);
  const { clientId } = await createClient(superAdmin, {
    type: "company",
    name: HIDDEN_CLIENT,
  });
  const project = async (name: string, pricingModel: string) => {
    const p = await createProject(superAdmin, { clientId, name });
    await setProjectPricing(superAdmin, {
      projectId: p.projectId,
      expectedPricingVersion: null,
      pricingModel,
      currencyCode: "USD",
      agreedAmount: pricingModel === "fixed" ? "20000" : null,
      hourlyRate: null,
    });
    return p.projectId;
  };
  projectId = await project("HTTP Finance Project", "task_based");
  hiddenProjectId = await project(HIDDEN_PROJECT, "fixed");
  archivedProjectId = await project("HTTP Finance Archived", "fixed");
  await addAssignment(superAdmin, { projectId, userId: users.member.id });
  taskId = (
    await createTask(superAdmin, {
      projectId,
      name: "HTTP Finance Task",
      ownerUserId: users.member.id,
    })
  ).taskId;
  await setTaskPrice(superAdmin, {
    taskId,
    expectedVersion: null,
    amount: TASK_PRICE[1],
  });
  paymentId = await payment(projectId, PAID[1], taskId);
  hiddenPaymentId = await payment(hiddenProjectId, HIDDEN_PAID[1]);
  archivedPaymentId = await payment(archivedProjectId, "10");
  await addSalaryPeriod(superAdmin, {
    employeeUserId: users.member.id,
    effectiveFrom: "2020-01-01",
    monthlySalary: SALARY[1],
    salaryCurrency: "USD",
    monthlyMinutes: 9600,
    salaryUsdRate: "1",
  });
  await createEntry(superAdmin, {
    requestId: randomUUID(),
    projectId,
    employeeUserId: users.member.id,
    workDate: addDays(companyToday(), -1),
    mode: "duration",
    duration: 60,
  });
  await syncCosts(superAdmin, { projectId });
  // Only closed projects can be archived.
  await completeProject(pool, archivedProjectId);
  await archiveProject(pool, archivedProjectId);

  for (const who of Object.keys(users) as Who[])
    cookies[who] = await signIn(users[who].email, password);
});

const ADMIN_PAGES = () => [
  "/finance/fees",
  "/finance/currencies",
  "/finance/costs",
  "/finance/salaries",
  `/finance/salaries?employee=${users.member.id}`,
];
const PAGES = () => [
  "/finance",
  "/finance/payments",
  `/finance/payments/${paymentId}`,
  "/finance/reports",
  ...["projects", "tasks", "employees", "contracts"].map(
    (r) => `/finance/reports?report=${r}&project=${projectId}`,
  ),
  ...ADMIN_PAGES(),
];
const VALUES = [
  ...PAID,
  ...HIDDEN_PAID,
  ...SALARY,
  ...TASK_PRICE,
  REFERENCE,
  NOTE,
];

describe("page access", () => {
  it("anonymous visitors are sent to sign-in", async () => {
    for (const p of PAGES()) expect(await summary(p), p).toBe("→/sign-in");
  });

  it("without finance.view every page is refused, with no finance data", async () => {
    for (const p of PAGES()) {
      expect(await summary(p, cookies.noFinance), p).toBe(FORBIDDEN);
      expect(await leaks(p, "noFinance", VALUES), p).toEqual([]);
    }
  });

  it("the Super Admin opens every page", async () => {
    for (const p of PAGES())
      expect(await summary(p, cookies.superAdmin), p).toBe("200");
  });

  it("each section needs its own permission, also by direct URL", async () => {
    for (const p of ["/finance/reports", ...ADMIN_PAGES()]) {
      expect(await summary(p, cookies.viewer), p).toBe(FORBIDDEN);
      expect(await leaks(p, "viewer", VALUES), p).toEqual([]);
    }
    // Fees Read opens the rules (read-only); nothing else.
    for (const p of ADMIN_PAGES())
      expect(await summary(p, cookies.member), p).toBe(
        p === "/finance/fees" ? "200" : FORBIDDEN,
      );
    expect(await html("/finance/fees", cookies.member)).not.toContain(
      "Add fee rule",
    );
  });

  it("payments: out of scope, unknown and malformed ids are 404", async () => {
    for (const [id, who] of [
      [hiddenPaymentId, "member"],
      [randomUUID(), "superAdmin"],
      ["not-a-uuid", "superAdmin"],
    ] as const) {
      const p = `/finance/payments/${id}`;
      expect(await summary(p, cookies[who]), p).toBe("404");
    }
    expect(
      await leaks(`/finance/payments/${hiddenPaymentId}`, "member", [
        ...HIDDEN_PAID,
        HIDDEN_PROJECT,
      ]),
    ).toEqual([]);
  });
});

describe("protected data never reaches the browser", () => {
  it("a viewer without field groups gets no value on any page", async () => {
    for (const p of [
      "/finance",
      "/finance/payments",
      `/finance/payments/${paymentId}`,
      `/finance/payments/${hiddenPaymentId}`,
      `/projects/${projectId}?tab=finance`,
      `/projects/${hiddenProjectId}?tab=finance`,
      `/tasks/${taskId}?tab=finance`,
      "/dashboard",
    ]) {
      expect(await summary(p, cookies.viewer), p).toBe("200");
      expect(await leaks(p, "viewer", VALUES), p).toEqual([]);
    }
    // Said, not shown as zero.
    expect(
      await html(`/finance/payments/${paymentId}`, cookies.viewer),
    ).toContain("Restricted");
  });

  it("a member gets their project's revenue only, also through URL filters", async () => {
    const payments = await html("/finance/payments", cookies.member);
    expect(payments).toContain(PAID[0]);
    const others = [
      ...HIDDEN_PAID,
      ...SALARY,
      HIDDEN_PROJECT,
      HIDDEN_CLIENT,
      REFERENCE,
      NOTE,
    ];
    for (const p of [
      "/finance",
      "/finance/payments",
      `/finance/payments?project=${hiddenProjectId}`,
      `/finance/payments/${paymentId}`,
      "/finance/reports",
      "/finance/reports?by=client",
      `/finance/reports?by=project&project=${hiddenProjectId}`,
      `/finance/reports?report=projects&project=${hiddenProjectId}`,
      `/finance/reports?report=projects&balance=outstanding`,
      `/finance/reports?report=tasks&project=${hiddenProjectId}`,
      `/finance/reports?report=employees`,
      `/finance/reports?report=contracts`,
      `/projects/${projectId}?tab=finance`,
      `/tasks/${taskId}?tab=finance`,
      "/dashboard",
    ]) {
      expect(await summary(p, cookies.member), p).toBe("200");
      expect(await leaks(p, "member", others), p).toEqual([]);
    }
    // Costs are restricted, so no cost and no profit is sent: 1 h costs
    // 4,242.42 ÷ 160 h = 26.52 USD.
    expect(
      await leaks(`/projects/${projectId}?tab=finance`, "member", ["26.52"]),
    ).toEqual([]);
    expect(
      await html(`/projects/${projectId}?tab=finance`, cookies.superAdmin),
    ).toContain("USD 26.52");
    expect(
      await html(
        `/finance/salaries?employee=${users.member.id}`,
        cookies.superAdmin,
      ),
    ).toContain(SALARY[0]);
  });

  it("partial scopes say that these are not company totals", async () => {
    const text = "These are not company totals";
    expect(await html("/finance", cookies.member)).toContain(text);
    expect(await html("/dashboard", cookies.member)).toContain(text);
    expect(await html("/finance", cookies.superAdmin)).not.toContain(text);
  });
});

describe("integrations", () => {
  it("the project and task tabs and the dashboard follow finance.view and reports", async () => {
    for (const p of [
      `/projects/${projectId}?tab=finance`,
      `/tasks/${taskId}?tab=finance`,
    ]) {
      expect(await leaks(p, "noFinance", VALUES), p).toEqual([]);
    }
    expect(
      await html(`/tasks/${taskId}?tab=finance`, cookies.superAdmin),
    ).toContain(TASK_PRICE[0]);
    expect(
      await html(`/projects/${projectId}?tab=finance`, cookies.superAdmin),
    ).toContain("Record payment");
    expect(await html("/dashboard", cookies.member)).toContain("Open finance");
    for (const who of ["viewer", "noFinance"] as const)
      expect(await html("/dashboard", cookies[who]), who).not.toContain(
        "Open finance",
      );
  });

  it("an archived project is read-only", async () => {
    for (const p of [
      `/projects/${archivedProjectId}?tab=finance`,
      `/finance/payments/${archivedPaymentId}`,
    ]) {
      const body = await html(p, cookies.superAdmin);
      expect(body, p).toContain("financial records are read-only");
      for (const action of [
        "Record payment",
        "Record refund",
        "Synchronise costs",
      ])
        expect(body, `${p} ${action}`).not.toContain(action);
    }
  });

  it("works without Tasks and without Timesheets; costs are then not available", async () => {
    for (const moduleKey of ["tasks", "timesheets"]) {
      await setModuleEnabled(superAdmin, { moduleKey, enabled: false });
      try {
        for (const p of [
          "/finance",
          "/finance/payments",
          `/finance/payments/${paymentId}`,
          "/finance/reports?report=projects",
        ])
          expect(
            await summary(p, cookies.superAdmin),
            `${moduleKey} ${p}`,
          ).toBe("200");
        expect(
          await html(`/projects/${projectId}?tab=finance`, cookies.superAdmin),
          moduleKey,
        ).toContain(PAID[0]);
        if (moduleKey === "timesheets")
          expect(await summary("/finance/costs", cookies.superAdmin)).toBe(
            FORBIDDEN,
          );
      } finally {
        await setModuleEnabled(superAdmin, { moduleKey, enabled: true });
      }
    }
  });

  it("disabling Finance removes every page, tab and widget", async () => {
    await setModuleEnabled(superAdmin, {
      moduleKey: "finance",
      enabled: false,
    });
    try {
      for (const p of PAGES())
        expect(await summary(p, cookies.superAdmin), p).toBe(FORBIDDEN);
      for (const p of [
        `/projects/${projectId}?tab=finance`,
        `/tasks/${taskId}?tab=finance`,
        "/dashboard",
      ])
        expect(
          await leaks(p, "superAdmin", [...PAID, "Open finance"]),
          p,
        ).toEqual([]);
    } finally {
      await setModuleEnabled(superAdmin, {
        moduleKey: "finance",
        enabled: true,
      });
    }
    expect(await summary("/finance", cookies.superAdmin)).toBe("200");
  });

  it("revoking the Finance permissions takes effect without signing out", async () => {
    expect(await summary("/finance", cookies.member)).toBe("200");
    await db
      .delete(rolePermission)
      .where(
        and(
          eq(rolePermission.roleId, memberRoleId),
          like(rolePermission.permissionKey, "finance.%"),
        ),
      );
    for (const p of PAGES())
      expect(await summary(p, cookies.member), p).toBe(FORBIDDEN);
    expect(
      await leaks(`/projects/${projectId}?tab=finance`, "member", PAID),
    ).toEqual([]);
  });
});
