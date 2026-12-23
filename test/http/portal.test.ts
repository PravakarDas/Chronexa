// The client portal over real HTTP, against the production build on
// chronexa_test: login page, magic link through real SMTP (the in-process
// sink), verification, cookie, company pages, logout, revocation and the
// separation from staff sessions. Synthetic data only.
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { db, pool } from "@/db";
import { account } from "@/db/schema";
import type { Actor } from "@/server/core/authz/actor";
import { bootstrapProtectedAdmin } from "@/server/modules/access/bootstrap";
import { setModuleEnabled } from "@/server/modules/access/module-service";
import { createClient } from "@/server/modules/clients/client-service";
import { client } from "@/server/modules/clients/schema";
import {
  disablePortal,
  enablePortal,
} from "@/server/modules/portal/access-service";
import {
  portalAccess,
  portalIdentity,
  portalLoginToken,
  portalRateLimit,
  portalSession,
} from "@/server/modules/portal/schema";
import {
  allSessions,
  allTokens,
  clearLimits,
  clientRef,
  identityId,
  insertExpired,
} from "@/server/modules/portal/tests/login-helpers";
import { createProject } from "@/server/modules/projects/project-service";
import { createMilestone } from "@/server/modules/tasks/milestone-service";
import { createTask } from "@/server/modules/tasks/task-service";
import {
  archiveProject,
  completeProject,
  completeTask,
} from "@/server/modules/tasks/tests/helpers";
import { createEntry } from "@/server/modules/timesheets/entry-service";
import { addDays, companyToday } from "@/lib/company-time";
import { actorOf } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { createUser } from "@/test/fixtures";
import { assertConnectedToTestDatabase } from "@/test/test-database";
import { baseUrl, get, postJson, signIn, signOut, summary } from "./client";
import { HTTP_TEST_SMTP_PORT, mailText, startSmtpSink } from "./smtp-sink";

const ONE = "one-company@client.test";
const TWO = "two-companies@client.test";
const LOGIN_SUBJECT = "Your Chronexa Client Portal login link";
const GENERIC = JSON.stringify({ ok: true });
const password = randomBytes(18).toString("base64url");

let sink: Awaited<ReturnType<typeof startSmtpSink>>;
let admin: Actor;
let staffCookie: string;
let alpha: string;
let beta: string;
const savedEnv: Record<string, string | undefined> = {};

// A distinct client address per request, so tests share no IP limit.
let ipCounter = 0;
const nextIp = () => `198.51.101.${(ipCounter = (ipCounter % 250) + 1)}`;
const post = (path: string, body: unknown, cookie = "", headers = {}) =>
  postJson(path, body, cookie, { "x-forwarded-for": nextIp(), ...headers });

async function company(name: string, email: string) {
  const r = await createClient(admin, {
    type: "company",
    name,
    primaryContact: {
      name: "Synthetic Contact",
      email,
      phone: null,
      jobTitle: null,
    },
    enablePortal: true,
  });
  return r.clientId;
}

beforeAll(async () => {
  await assertConnectedToTestDatabase((q) => pool.query(q));
  await resetDatabase();
  sink = await startSmtpSink();
  const env = {
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: String(HTTP_TEST_SMTP_PORT),
    SMTP_SECURE: "false",
    SMTP_REQUIRE_TLS: "false",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
    MAIL_FROM: "Chronexa Test <no-reply@example.test>",
    BETTER_AUTH_URL: baseUrl(),
  };
  for (const k of Object.keys(env)) savedEnv[k] = process.env[k];
  Object.assign(process.env, env);

  const sa = await createUser("HTTP Portal Admin");
  await bootstrapProtectedAdmin(db, sa.email);
  await db.insert(account).values({
    id: randomUUID(),
    accountId: sa.id,
    providerId: "credential",
    userId: sa.id,
    password: await hashPassword(password),
  });
  await setModuleEnabled(await actorOf(sa.id), {
    moduleKey: "portal",
    enabled: true,
  });
  admin = await actorOf(sa.id);
  alpha = await company("Alpha Synthetic Company", ONE);
  await company("Gamma Synthetic Company", TWO);
  beta = await company("Beta Synthetic Company", TWO);
  // Canary: this account exists only in chronexa_test.
  staffCookie = await signIn(sa.email, password);
});

afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await sink?.close();
});
beforeEach(() => clearLimits());

const loginMails = (email: string) =>
  sink.messages.filter(
    (m) => m.to.includes(email) && m.raw.includes(LOGIN_SUBJECT),
  );

/**
 * Asks for a link and waits until the server is done with it. The server
 * answers first, then looks the address up, sends the email and, last,
 * deletes ended rate-limit windows: this marker going away shows the end.
 */
async function requestLogin(email: string) {
  const key = `test:${randomUUID()}`;
  await db.insert(portalRateLimit).values({
    key,
    count: 1,
    windowStartedAt: sql`now() - interval '2 hours'`,
    expiresAt: sql`now() - interval '1 hour'`,
  });
  const r = await post("/portal/api/login", { email });
  await vi.waitFor(
    async () =>
      expect(
        await db
          .select({ key: portalRateLimit.key })
          .from(portalRateLimit)
          .where(eq(portalRateLimit.key, key)),
      ).toEqual([]),
    { timeout: 10_000, interval: 50 },
  );
  return r;
}

async function linkToken(email: string): Promise<string> {
  const before = loginMails(email).length;
  const r = await requestLogin(email);
  expect(r.status).toBe(200);
  await sink.waitFor(() => loginMails(email).length > before);
  const m = /\/portal\/verify#token=([A-Za-z0-9_-]{43})/.exec(
    mailText(loginMails(email)[before]),
  );
  if (!m) throw new Error("No portal link in the captured email.");
  return m[1];
}

/** Signs in through the emailed link; returns the Cookie header. */
async function portalSignIn(email: string) {
  const r = await post("/portal/api/verify", { token: await linkToken(email) });
  expect(r.status).toBe(200);
  const setCookie = r.headers.getSetCookie();
  expect(setCookie).toHaveLength(1);
  return {
    setCookie: setCookie[0],
    cookie: setCookie[0].split(";")[0],
    body: (await r.json()) as { redirectTo: string },
  };
}

describe("public pages", () => {
  it.each(["/portal", "/portal/verify"])(
    "%s is public, private to caches and without staff data",
    async (path) => {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toContain("no-store");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(r.headers.getSetCookie()).toEqual([]);
      expect(await r.text()).not.toContain("Alpha Synthetic");
    },
  );

  it("the login page has its texts and no other way in", async () => {
    const page = await (await get("/portal")).text();
    expect(page).toContain("Client Portal");
    expect(page).toContain(
      "Enter your authorised email address to receive a secure login link.",
    );
    expect(page).toContain("Send Login Link");
    expect(page).not.toContain('type="password"');
  });

  it("only /portal itself is public, and staff pages still need a staff session", async () => {
    expect(await summary("/portal-x")).toBe("→/sign-in");
    expect(await summary("/dashboard")).toBe("→/sign-in");
    expect(await summary("/sign-in")).toBe("200");
  });

  it("protected pages lead to the portal login, never to staff sign-in", async () => {
    expect(await summary("/portal/companies")).toBe("→/portal");
    expect(await summary(`/portal/${alpha}`)).toBe("→/portal");
    expect(
      await summary(
        `/portal/${alpha}`,
        `chronexa_portal_session=${"A".repeat(43)}`,
      ),
    ).toBe("→/portal");
  });
});

describe("login", () => {
  it("answers the same for every address and mails only the authorised one", async () => {
    const before = sink.messages.length;
    const unknown = await requestLogin("nobody@client.test");
    const known = await requestLogin(ONE);
    for (const r of [unknown, known]) {
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toContain("no-store");
      expect(await r.text()).toBe(GENERIC);
    }
    await sink.waitFor(() => sink.messages.length > before);
    expect(sink.messages.slice(before).flatMap((m) => m.to)).toEqual([ONE]);
    expect(await db.select().from(portalIdentity)).toHaveLength(2);
  });

  it("refuses other origins, GET and repeated requests", async () => {
    const foreign = { origin: "https://evil.example.test" };
    for (const path of ["login", "verify", "logout"]) {
      const r = await post(`/portal/api/${path}`, {}, "", foreign);
      expect(r.status).toBe(403);
      expect((await get(`/portal/api/${path}`)).status).toBe(405);
    }
    let last = 0;
    for (let i = 0; i < 21; i += 1) {
      const r = await postJson("/portal/api/login", {
        email: "nobody@client.test",
      });
      last = r.status;
    }
    expect(last).toBe(429);
  });

  it("a mail scanner opening the link changes nothing", async () => {
    const token = await linkToken(ONE);
    const sessions = (await allSessions()).length;
    for (const path of ["/portal/verify", `/portal/verify?token=${token}`]) {
      const r = await get(path);
      expect(r.status).toBe(200);
      expect(r.headers.getSetCookie()).toEqual([]);
    }
    expect(await allSessions()).toHaveLength(sessions);
    const r = await post("/portal/api/verify", { token });
    expect(r.status).toBe(200);
    const again = await post("/portal/api/verify", { token });
    expect(again.status).toBe(400);
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  it("sets a limited cookie and shows its value nowhere", async () => {
    const s = await portalSignIn(ONE);
    expect(s.body).toEqual({ redirectTo: `/portal/${alpha}` });
    expect(s.setCookie).toMatch(
      /^chronexa_portal_session=[A-Za-z0-9_-]{43}; Path=\/portal; Max-Age=3600; HttpOnly; SameSite=Lax$/,
    );
    const r = await get(`/portal/${alpha}`, s.cookie);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("no-store");
    const page = await r.text();
    expect(page).toContain("Alpha Synthetic Company");
    expect(page).not.toContain(s.cookie.split("=")[1]);
    expect(page).not.toContain(await identityId(ONE));
    // Already signed in: the login page leads on.
    expect(await summary("/portal", s.cookie)).toBe(`→/portal/${alpha}`);
    expect(await summary("/portal/companies", s.cookie)).toBe(
      `→/portal/${alpha}`,
    );
  });
});

describe("companies", () => {
  it("offers only authorised companies and keeps the session's end", async () => {
    const s = await portalSignIn(TWO);
    expect(s.body).toEqual({ redirectTo: "/portal/companies" });
    const before = await allSessions();
    const chooser = await (await get("/portal/companies", s.cookie)).text();
    expect(chooser).toContain("Beta Synthetic Company");
    expect(chooser).toContain("Gamma Synthetic Company");
    expect(chooser).not.toContain("Alpha Synthetic Company");
    expect(chooser).not.toContain("Synthetic Contact");
    const page = await get(`/portal/${beta}`, s.cookie);
    expect(page.status).toBe(200);
    expect(page.headers.getSetCookie()).toEqual([]);
    expect(await page.text()).toContain("Switch company");
    expect(await allSessions()).toEqual(before);
  });

  it("refuses another company exactly like one that does not exist", async () => {
    const { cookie } = await portalSignIn(TWO);
    for (const id of [alpha, randomUUID(), "not-an-id"]) {
      const r = await get(`/portal/${id}`, cookie);
      expect(r.status).toBe(404);
      expect(await r.text()).not.toContain("Alpha Synthetic Company");
    }
  });

  it("drops a company as soon as it is unavailable", async () => {
    const { cookie } = await portalSignIn(TWO);
    // Straight in the table: no service ends the session, so this is the
    // check made on every request.
    const set = (portalEnabled: boolean) =>
      db.update(client).set({ portalEnabled }).where(eq(client.id, beta));
    await set(false);
    try {
      expect(await summary(`/portal/${beta}`, cookie)).toBe("404");
    } finally {
      await set(true);
    }
  });
});

describe("ending a session", () => {
  it("signs out by POST only, and can be repeated", async () => {
    const { cookie } = await portalSignIn(ONE);
    await get("/portal/api/logout", cookie);
    expect(await summary(`/portal/${alpha}`, cookie)).toBe("200");
    for (let i = 0; i < 2; i += 1) {
      const r = await post("/portal/api/logout", {}, cookie);
      expect(r.status).toBe(200);
      expect(r.headers.getSetCookie()).toEqual([
        "chronexa_portal_session=; Path=/portal; Max-Age=0; HttpOnly; SameSite=Lax",
      ]);
    }
    expect(await summary(`/portal/${alpha}`, cookie)).toBe("→/portal");
  });

  it("refuses an expired session and an expired link", async () => {
    const id = await identityId(ONE);
    const ended = await insertExpired(portalSession, id);
    expect(
      await summary(`/portal/${alpha}`, `chronexa_portal_session=${ended}`),
    ).toBe("→/portal");
    await db
      .update(portalLoginToken)
      .set({ revokedAt: sql`now()` })
      .where(
        sql`${portalLoginToken.identityId} = ${id} and consumed_at is null and revoked_at is null`,
      );
    const link = await insertExpired(portalLoginToken, id);
    expect((await post("/portal/api/verify", { token: link })).status).toBe(
      400,
    );
  });

  it("disabling the client portal signs its users out at once", async () => {
    const gone = await company("Delta Synthetic Company", "delta@client.test");
    const { cookie } = await portalSignIn("delta@client.test");
    expect(await summary(`/portal/${gone}`, cookie)).toBe("200");
    await disablePortal(admin, await clientRef(gone));
    expect(await summary(`/portal/${gone}`, cookie)).toBe("→/portal");
  });

  it("a disabled client portal refuses every way in, and enabling revives nothing", async () => {
    const email = "zeta@client.test";
    const zeta = await company("Zeta Synthetic Company", email);
    const bystander = await portalSignIn(ONE);
    const { cookie } = await portalSignIn(email);
    const unused = await linkToken(email);
    await disablePortal(admin, await clientRef(zeta));

    const mails = loginMails(email).length;
    const refused = async () => {
      for (const path of ["/portal/companies", `/portal/${zeta}`])
        expect(await summary(path, cookie)).toBe("→/portal");
      // The login page itself, not a redirect into the portal.
      expect(await summary("/portal", cookie)).toBe("200");
      const r = await post("/portal/api/verify", { token: unused });
      expect(r.status).toBe(400);
      expect(r.headers.getSetCookie()).toEqual([]);
      expect(loginMails(email)).toHaveLength(mails);
    };
    await refused();
    const tokens = await allTokens();
    for (const address of [email, "nobody@client.test"]) {
      const r = await requestLogin(address);
      expect([r.status, await r.text()]).toEqual([200, GENERIC]);
    }
    expect(loginMails(email)).toHaveLength(mails);
    expect(await allTokens()).toEqual(tokens);
    // Another client's user is not affected.
    expect(await summary(`/portal/${alpha}`, bystander.cookie)).toBe("200");

    await enablePortal(admin, await clientRef(zeta));
    await refused();
    await clearLimits();
    const again = await portalSignIn(email);
    expect(await summary(`/portal/${zeta}`, again.cookie)).toBe("200");
  });

  it("disabling one company keeps the person's access to the other", async () => {
    const email = "eta-theta@client.test";
    const eta = await company("Eta Synthetic Company", email);
    const theta = await company("Theta Synthetic Company", email);
    const before = await portalSignIn(email);
    expect(await summary(`/portal/${eta}`, before.cookie)).toBe("200");
    await disablePortal(admin, await clientRef(eta));
    // Sessions belong to the person, so this one ends for both companies.
    expect(await summary(`/portal/${theta}`, before.cookie)).toBe("→/portal");
    const after = await portalSignIn(email);
    expect(after.body).toEqual({ redirectTo: `/portal/${theta}` });
    expect(await summary(`/portal/${theta}`, after.cookie)).toBe("200");
    expect(await summary(`/portal/${eta}`, after.cookie)).toBe("404");
  });
});

describe("staff and portal sessions", () => {
  it("neither opens the other's pages, also for the same email", async () => {
    const own = await company("Epsilon Synthetic Company", admin.email);
    const portal = await portalSignIn(admin.email);
    expect(await summary(`/portal/${own}`, portal.cookie)).toBe("200");
    expect(await summary("/dashboard", portal.cookie)).toBe("→/sign-in");
    expect(await summary("/clients", portal.cookie)).toBe("→/sign-in");
    expect(await summary(`/portal/${own}`, staffCookie)).toBe("→/portal");
    // A staff member sees the portal login page, not their dashboard.
    expect(await summary("/portal", staffCookie)).toBe("200");
    // A staff token under the portal cookie's name is worth nothing.
    const staffToken = decodeURIComponent(staffCookie.split("=")[1]).split(
      ".",
    )[0];
    expect(
      await summary(`/portal/${own}`, `chronexa_portal_session=${staffToken}`),
    ).toBe("→/portal");
  });

  it("coexist in one browser and end independently", async () => {
    const staff = await signIn(admin.email, password);
    const portal = await portalSignIn(ONE);
    const both = `${staff}; ${portal.cookie}`;
    expect(await summary("/dashboard", both)).toBe("200");
    expect(await summary(`/portal/${alpha}`, both)).toBe("200");

    await post("/portal/api/logout", {}, both);
    expect(await summary(`/portal/${alpha}`, both)).toBe("→/portal");
    expect(await summary("/dashboard", both)).toBe("200");

    const second = await portalSignIn(ONE);
    const bothAgain = `${staff}; ${second.cookie}`;
    await signOut(bothAgain);
    expect(await summary("/dashboard", bothAgain)).toBe("→/sign-in");
    expect(await summary(`/portal/${alpha}`, bothAgain)).toBe("200");
  });
});

describe("projects", () => {
  const SHOW = { visibility: "client_visible" };
  let shown: string;
  let hidden: string;
  let theirs: string;
  let taskId: string;
  let nestedId: string;
  let parent: string;
  let old: string;
  let oldTask: string;
  let milestoneId: string;
  const secrets: string[] = [];

  beforeAll(async () => {
    const add = async (clientId: string, name: string, over = {}) =>
      (
        await createProject(admin, {
          clientId,
          name,
          description: "INTERNAL-7f3a description",
          internalNotes: "INTERNAL-7f3a notes",
          ...over,
        })
      ).projectId;
    shown = await add(alpha, "Shown Synthetic Project", {
      ...SHOW,
      clientNotes: "Hello **synthetic** client",
    });
    hidden = await add(alpha, "INTERNAL-7f3a project");
    theirs = await add(beta, "Beta Synthetic Project", SHOW);
    milestoneId = (
      await createMilestone(admin, {
        projectId: shown,
        name: "Shown Milestone",
        description: "INTERNAL-7f3a milestone text",
        ...SHOW,
      })
    ).milestoneId;
    const task = async (name: string, over = {}) =>
      (
        await createTask(admin, {
          projectId: shown,
          name,
          description: "INTERNAL-7f3a task text",
          ...over,
        })
      ).taskId;
    parent = await task("INTERNAL-7f3a parent", {
      clientNotes: "INTERNAL-7f3a unpublished notes",
    });
    taskId = await task("Shown Subtask", {
      ...SHOW,
      parentTaskId: parent,
      milestoneId,
      clientNotes:
        "Shown **task update**\n\n<script>alert('x')</script>\n\n[bad](javascript:alert(1))",
    });
    nestedId = await task("Shown Nested", { ...SHOW, parentTaskId: taskId });
    await task("INTERNAL-7f3a nested", { parentTaskId: taskId });
    for (const [target, duration, billableMinutes] of [
      [taskId, 61, 61],
      [parent, 137, 122],
    ] as const)
      await createEntry(admin, {
        requestId: randomUUID(),
        projectId: shown,
        taskId: target,
        workDate: addDays(companyToday(), -1),
        mode: "duration",
        duration,
        billableMinutes,
        description: "INTERNAL-7f3a work note",
      });
    old = await add(alpha, "Shown Old Project", SHOW);
    oldTask = await task("Shown Old Task", { ...SHOW, projectId: old });
    await completeTask(pool, oldTask);
    await completeProject(pool, old);
    await archiveProject(pool, old);
    // Distinctive actual time (3:18) next to the billable 3:03.
    secrets.push("INTERNAL-7f3a", "3:18 h", "PRJ-", "TSK-", hidden, parent);
    secrets.push(admin.userId, "HTTP Portal Admin");
  });

  const clean = (body: string) =>
    expect(secrets.filter((s) => body.includes(s))).toEqual([]);

  it("shows the dashboard and the project, with nothing internal in HTML or data", async () => {
    const { cookie } = await portalSignIn(ONE);
    const project = `/portal/${alpha}/projects/${shown}`;
    for (const [path, texts] of [
      [`/portal/${alpha}`, ["Shown Synthetic Project", "3:03", "0 of 1 done"]],
      [
        project,
        [
          "Shown Synthetic Project",
          "<strong>synthetic</strong>",
          "Shown Milestone",
          "Shown Subtask",
          "Subtasks",
          // Closed at first, so only in the data of the page.
          "Shown Nested",
          "3:03",
          "1:01",
          `href="${project}/tasks/${taskId}"`,
          "Client Update",
          "<strong>task update</strong>",
        ],
      ],
      [
        `${project}/tasks/${taskId}`,
        [
          "Shown Subtask</h1>",
          "Client Update",
          "<strong>task update</strong>",
          'aria-label="Breadcrumb"',
          "Back to project",
          "Shown Milestone",
          "0 of 1 done",
          "1:01",
          `href="${project}/tasks/${nestedId}"`,
        ],
      ],
      [
        `${project}/tasks/${nestedId}`,
        ["Shown Nested</h1>", "No subtasks to show."],
      ],
      // A page number that is not one gives the nearest page.
      [`${project}?page=abc`, ["Shown Subtask"]],
      [`${project}/tasks/${taskId}?page=-1`, ["Shown Nested"]],
      [
        `/portal/${alpha}/projects/${old}/tasks/${oldTask}`,
        ["Shown Old Task</h1>", "Archived", "This project is archived."],
      ],
    ] as const) {
      const r = await get(path, cookie);
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toContain("no-store");
      expect(r.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'",
      );
      expect(r.headers.getSetCookie()).toEqual([]);
      // The HTML also holds the data sent to client components.
      const body = await r.text();
      for (const text of texts) expect(body).toContain(text);
      // A task without notes has no section for them.
      if (path.endsWith(nestedId)) expect(body).not.toContain("Client Update");
      // Markup in notes is never output as HTML.
      expect(body).not.toContain("<script>alert(");
      expect(body).not.toContain('href="javascript:');
      clean(body);
      const data = await fetch(baseUrl() + path, {
        headers: { cookie, rsc: "1", "x-forwarded-for": nextIp() },
      });
      clean(await data.text());
    }
  });

  it("answers 404 for every project that is not the company's and visible", async () => {
    const { cookie } = await portalSignIn(ONE);
    for (const id of [
      hidden,
      theirs,
      taskId,
      milestoneId,
      randomUUID(),
      "not-an-id",
    ]) {
      const r = await get(`/portal/${alpha}/projects/${id}`, cookie);
      expect(r.status, id).toBe(404);
      expect(r.headers.get("cache-control")).toContain("no-store");
      const body = await r.text();
      expect(body).not.toContain("Beta Synthetic");
      expect(body).not.toContain("INTERNAL-7f3a");
    }
    // Their project under their company, with this person's session.
    expect(await summary(`/portal/${beta}/projects/${theirs}`, cookie)).toBe(
      "404",
    );
  });

  it("answers 404 for every task that is not the project's and visible", async () => {
    const { cookie } = await portalSignIn(ONE);
    for (const [project, id] of [
      [shown, parent],
      [shown, milestoneId],
      [shown, randomUUID()],
      [shown, "not-an-id"],
      [old, taskId],
      [theirs, taskId],
      [hidden, taskId],
    ]) {
      const path = `/portal/${alpha}/projects/${project}/tasks/${id}`;
      const r = await get(path, cookie);
      expect(r.status, path).toBe(404);
      const body = await r.text();
      expect(body).not.toContain("INTERNAL-7f3a");
      expect(body).not.toContain("Shown Subtask");
    }
    expect(
      await summary(
        `/portal/${beta}/projects/${shown}/tasks/${taskId}`,
        cookie,
      ),
    ).toBe("404");
  });

  it("needs a portal session: none and a staff session lead to the login", async () => {
    for (const cookie of ["", staffCookie])
      for (const path of [
        `/portal/${alpha}`,
        `/portal/${alpha}/projects/${shown}`,
        `/portal/${alpha}/projects/${shown}/tasks/${taskId}`,
      ])
        expect(await summary(path, cookie)).toBe("→/portal");
  });

  it("switches between companies within one session", async () => {
    const { cookie } = await portalSignIn(TWO);
    const sessions = await allSessions();
    expect(await (await get(`/portal/${beta}`, cookie)).text()).toContain(
      "Beta Synthetic Project",
    );
    const [{ id: gamma }] = await db
      .select({ id: client.id })
      .from(client)
      .where(eq(client.name, "Gamma Synthetic Company"));
    const other = await (await get(`/portal/${gamma}`, cookie)).text();
    expect(other).toContain("No projects to show yet");
    expect(other).not.toContain("Beta Synthetic Project");
    expect(await summary(`/portal/${gamma}/projects/${theirs}`, cookie)).toBe(
      "404",
    );
    expect(await allSessions()).toEqual(sessions);
  });
});

// Last: it switches the module off.
describe("module switch", () => {
  it("ends every session and link, sends nothing, and revives nothing", async () => {
    const { cookie } = await portalSignIn(ONE);
    const token = await linkToken(ONE);
    await setModuleEnabled(admin, { moduleKey: "portal", enabled: false });
    expect(await summary(`/portal/${alpha}`, cookie)).toBe("→/portal");
    expect((await post("/portal/api/verify", { token })).status).toBe(400);
    const mails = loginMails(ONE).length;
    const tokens = await allTokens();
    // Finished before the module is back on: otherwise the request may find
    // it on and rightly send a link.
    const r = await requestLogin(ONE);
    expect([r.status, await r.text()]).toEqual([200, GENERIC]);
    expect(loginMails(ONE)).toHaveLength(mails);
    expect(await allTokens()).toEqual(tokens);

    await setModuleEnabled(admin, { moduleKey: "portal", enabled: true });
    expect(await summary(`/portal/${alpha}`, cookie)).toBe("→/portal");
    expect((await post("/portal/api/verify", { token })).status).toBe(400);
    expect(
      (await db.select().from(portalAccess)).every(
        (a) => a.status === "active",
      ),
    ).toBe(true);
    expect(loginMails(ONE)).toHaveLength(mails);
    expect(await allTokens()).toEqual(tokens);
    await clearLimits();
    // A new login works, and it is the only email since the switch.
    await portalSignIn(ONE);
    expect(loginMails(ONE)).toHaveLength(mails + 1);
  });
});
