// Project links (http/https only, explicit visibility, removal history) and
// duplication (opt-in copying, source-read and destination-write checks,
// cross-client confirmation, audit privacy). Synthetic data.
import { count, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/db";
import { AppError } from "@/server/core/authz/errors";
import { deactivateClient } from "@/server/modules/clients/client-service";
import { addAssignment } from "@/server/modules/projects/assignment-service";
import { duplicateProject } from "@/server/modules/projects/duplicate-service";
import { archiveProject } from "@/server/modules/projects/lifecycle-service";
import {
  addLink,
  removeLink,
  updateLink,
} from "@/server/modules/projects/link-service";
import { setProjectPricing } from "@/server/modules/projects/pricing-service";
import { getProject } from "@/server/modules/projects/project-service";
import {
  project,
  projectAssignment,
  projectLink,
  projectPricing,
  projectZohoApplication,
} from "@/server/modules/projects/schema";
import { linkUrlSchema } from "@/server/modules/projects/validation";
import { errorCode, setupAccess } from "@/test/actors";
import { resetDatabase } from "@/test/db";
import { deactivateEmployeeRow } from "../../clients/tests/helpers";
import {
  CLIENTS_ALL,
  FULL,
  PROJECT_ACTIONS,
  blob,
  employeeWith,
  makeClient,
  makeProject,
  makeZohoApp,
  moveTo,
  projectAudit,
  projectRow,
  statusByLabel,
  withProjectScope,
} from "./helpers";

let ctx: Awaited<ReturnType<typeof setupAccess>>;
let boss: Awaited<ReturnType<typeof employeeWith>>;

beforeEach(async () => {
  await resetDatabase();
  ctx = await setupAccess();
  boss = await employeeWith(FULL, "Link Boss");
});

describe("links", () => {
  it("accepts http(s) only, adds https:// to bare domains, rejects credentials and other schemes", () => {
    expect(linkUrlSchema.parse("example.test/docs")).toBe(
      "https://example.test/docs",
    );
    expect(linkUrlSchema.parse("http://example.test?q=1#x")).toBe(
      "http://example.test?q=1#x",
    );
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,hi",
      "ftp://example.test",
      "https://user:pass@example.test",
      "https://user@example.test",
      "https://exa mple.test",
      "file:///etc/passwd",
      "",
    ]) {
      expect(linkUrlSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("needs manage_links and an explicit visibility; edits are versioned; removal keeps history", async () => {
    const { projectId } = await makeProject(boss.actor);
    const viewer = await employeeWith(
      [["projects.view", "all"]],
      "Link Viewer",
    );
    expect(
      await errorCode(
        addLink(viewer.actor, {
          projectId,
          title: "Doc",
          url: "https://example.test",
          visibility: "internal",
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        addLink(boss.actor, {
          projectId,
          title: "Doc",
          url: "https://example.test",
        }),
      ),
    ).toBe("VALIDATION");
    const { linkId } = await addLink(boss.actor, {
      projectId,
      title: "Doc",
      url: "https://example.test",
      visibility: "client_visible",
    });
    expect(
      await updateLink(boss.actor, {
        linkId,
        expectedVersion: 1,
        title: "Spec",
      }),
    ).toMatchObject({ version: 2 });
    expect(
      await errorCode(
        updateLink(boss.actor, { linkId, expectedVersion: 1, title: "Stale" }),
      ),
    ).toBe("CONFLICT");
    await removeLink(boss.actor, { linkId, expectedVersion: 2 });
    expect((await getProject(boss.actor, projectId)).links).toEqual([]);
    const [row] = await db
      .select()
      .from(projectLink)
      .where(eq(projectLink.id, linkId));
    expect(row.removedAt).not.toBeNull();
    expect(row.removedBy).toBe(boss.user.id);
    const actions = (await projectAudit(projectId)).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "project.link_added",
        "project.link_updated",
        "project.link_removed",
      ]),
    );
  });

  it("links of projects outside the actor's scope are not found", async () => {
    const { projectId } = await makeProject(boss.actor);
    const { linkId } = await addLink(boss.actor, {
      projectId,
      title: "Doc",
      url: "https://example.test",
      visibility: "internal",
    });
    const own = await employeeWith(withProjectScope(FULL, "own"), "Own Links");
    expect(
      await errorCode(
        updateLink(own.actor, { linkId, expectedVersion: 1, title: "Mine" }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(removeLink(own.actor, { linkId, expectedVersion: 1 })),
    ).toBe("NOT_FOUND");
  });
});

describe("duplication", () => {
  async function richSource() {
    const { clientId } = await makeClient(boss.actor, {
      name: "Source Client",
    });
    const app = await makeZohoApp(ctx.superAdmin, "Zoho Creator");
    const member = await employeeWith(
      [["projects.view", "assigned"]],
      "Member",
    );
    const leaver = await employeeWith(
      [["projects.view", "assigned"]],
      "Leaver",
    );
    const src = await makeProject(boss.actor, {
      clientId,
      name: "Source",
      priority: "high",
      description: "Source description",
      clientNotes: "Client note",
      internalNotes: "Internal note",
      zohoApplicationIds: [app],
    });
    await addLink(boss.actor, {
      projectId: src.projectId,
      title: "Doc",
      url: "https://example.test",
      visibility: "internal",
    });
    await setProjectPricing(boss.actor, {
      projectId: src.projectId,
      expectedPricingVersion: null,
      pricingModel: "hourly",
      currencyCode: "EUR",
      hourlyRate: "80",
    });
    await addAssignment(boss.actor, {
      projectId: src.projectId,
      userId: member.user.id,
    });
    await addAssignment(boss.actor, {
      projectId: src.projectId,
      userId: leaver.user.id,
    });
    await deactivateEmployeeRow(leaver.user.id);
    return { ...src, clientId, app, member };
  }

  it("copies nothing unless selected: new code, default status, actor as owner", async () => {
    const src = await richSource();
    const me = await employeeWith(FULL, "Duplicator");
    const r = await duplicateProject(me.actor, {
      sourceProjectId: src.projectId,
      clientId: src.clientId,
      name: "Copy",
    });
    const copy = await getProject(me.actor, r.projectId);
    expect(copy.code).not.toBe((await projectRow(src.projectId)).code);
    expect(copy.status.id).toBe((await statusByLabel("Not Started")).id);
    expect(copy.owner.userId).toBe(me.user.id);
    expect(copy.priority).toBe("high");
    expect(copy.description).toBeNull();
    expect(copy.clientNotes).toBeNull();
    expect(copy.internalNotes).toBeNull();
    expect(copy.links).toEqual([]);
    expect(copy.pricing).toBeNull();
    expect(copy.assignments).toEqual([]);
    expect(copy.zohoApplications).toEqual([]);
  });

  it("copies selected content; skips inactive assignees and reports them", async () => {
    const src = await richSource();
    const r = await duplicateProject(boss.actor, {
      sourceProjectId: src.projectId,
      clientId: src.clientId,
      name: "Full copy",
      copy: [
        "description",
        "clientNotes",
        "internalNotes",
        "links",
        "pricing",
        "assignments",
        "zohoApplications",
      ],
    });
    expect(r.skippedAssignments).toBe(1);
    const copy = await getProject(boss.actor, r.projectId);
    expect(copy.description).toBe("Source description");
    expect(copy.internalNotes).toBe("Internal note");
    expect(copy.links.map((l) => l.title)).toEqual(["Doc"]);
    expect(copy.pricing).toMatchObject({
      pricingModel: "hourly",
      currencyCode: "EUR",
      hourlyRate: "80.0000",
    });
    expect(copy.assignments.map((a) => a.userId)).toEqual([src.member.user.id]);
    expect(copy.zohoApplications.map((z) => z.id)).toEqual([src.app]);
  });

  // Refusals per copy option. Field groups (internal notes, pricing) are
  // field-level permissions and refuse with FIELD_FORBIDDEN; links and
  // assignments are actions and refuse with FORBIDDEN. Edit implies Read, so
  // a field's "source read" is covered by its Edit check; the source itself
  // must be in the actor's projects.view scope (NOT_FOUND otherwise).
  async function rowCounts() {
    const n = async (t: PgTable) =>
      (await db.select({ n: count() }).from(t))[0].n;
    return {
      projects: await n(project),
      links: await n(projectLink),
      pricing: await n(projectPricing),
      assignments: await n(projectAssignment),
      zoho: await n(projectZohoApplication),
    };
  }

  async function refused(
    actor: Parameters<typeof duplicateProject>[0],
    input: Record<string, unknown>,
  ) {
    const before = await rowCounts();
    const code = await errorCode(duplicateProject(actor, input));
    // Nothing created, nothing partially copied.
    expect(await rowCounts()).toEqual(before);
    return code;
  }

  it("missing source read: a source outside the projects.view scope is not found, whatever is selected", async () => {
    const src = await richSource();
    const own = await employeeWith(withProjectScope(FULL, "own"), "Own Source");
    for (const copy of [
      [],
      ["pricing"],
      ["internalNotes"],
      ["links", "assignments"],
    ]) {
      expect(
        await refused(own.actor, {
          sourceProjectId: src.projectId,
          clientId: src.clientId,
          name: "Hidden",
          copy,
        }),
        copy.join(","),
      ).toBe("NOT_FOUND");
    }
  });

  it("internal notes need the internal-notes Edit field (Read is not enough)", async () => {
    const src = await richSource();
    const none = await employeeWith(
      FULL.filter(([k]) => k !== "projects.fields.internal_notes.edit"),
      "No Notes",
    );
    const reader = await employeeWith(
      [
        ...FULL.filter(([k]) => k !== "projects.fields.internal_notes.edit"),
        ["projects.fields.internal_notes.read", null],
      ],
      "Notes Reader",
    );
    for (const actor of [none.actor, reader.actor]) {
      expect(
        await refused(actor, {
          sourceProjectId: src.projectId,
          clientId: src.clientId,
          name: "N",
          copy: ["internalNotes"],
        }),
      ).toBe("FIELD_FORBIDDEN");
    }
  });

  it("pricing needs the pricing Edit field; Read without Edit is refused", async () => {
    const src = await richSource();
    const none = await employeeWith(
      FULL.filter(([k]) => k !== "projects.fields.pricing.edit"),
      "No Pricing",
    );
    const reader = await employeeWith(
      [
        ...FULL.filter(([k]) => k !== "projects.fields.pricing.edit"),
        ["projects.fields.pricing.read", null],
      ],
      "Pricing Reader",
    );
    for (const actor of [none.actor, reader.actor]) {
      expect(
        await refused(actor, {
          sourceProjectId: src.projectId,
          clientId: src.clientId,
          name: "P",
          copy: ["pricing"],
        }),
      ).toBe("FIELD_FORBIDDEN");
    }
  });

  it("links need projects.manage_links", async () => {
    const src = await richSource();
    const noLinks = await employeeWith(
      FULL.filter(([k]) => k !== "projects.manage_links"),
      "No Links",
    );
    expect(
      await refused(noLinks.actor, {
        sourceProjectId: src.projectId,
        clientId: src.clientId,
        name: "L",
        copy: ["links"],
      }),
    ).toBe("FORBIDDEN");
  });

  it("assignments need projects.manage_assignments", async () => {
    const src = await richSource();
    const noTeam = await employeeWith(
      FULL.filter(([k]) => k !== "projects.manage_assignments"),
      "No Team",
    );
    expect(
      await refused(noTeam.actor, {
        sourceProjectId: src.projectId,
        clientId: src.clientId,
        name: "A",
        copy: ["assignments"],
      }),
    ).toBe("FORBIDDEN");
  });

  it("one refused option refuses the whole duplication, even with permitted options selected", async () => {
    const src = await richSource();
    const noPricing = await employeeWith(
      FULL.filter(([k]) => k !== "projects.fields.pricing.edit"),
      "Mixed",
    );
    expect(
      await refused(noPricing.actor, {
        sourceProjectId: src.projectId,
        clientId: src.clientId,
        name: "Mixed",
        copy: [
          "description",
          "links",
          "assignments",
          "zohoApplications",
          "pricing",
        ],
      }),
    ).toBe("FIELD_FORBIDDEN");
  });

  it("the same actors may duplicate without the refused option (nothing else is gated)", async () => {
    const src = await richSource();
    const limited = await employeeWith(
      [...PROJECT_ACTIONS, ...CLIENTS_ALL],
      "Limited",
    );
    const r = await duplicateProject(limited.actor, {
      sourceProjectId: src.projectId,
      clientId: src.clientId,
      name: "Plain copy",
      copy: ["description", "clientNotes", "zohoApplications"],
    });
    expect((await projectRow(r.projectId)).description).toBe(
      "Source description",
    );
  });

  it("projects.duplicate requires projects.create", async () => {
    const src = await richSource();
    const noCreate = await employeeWith(
      FULL.filter(([k]) => k !== "projects.create"),
      "No Create",
    );
    expect(
      await refused(noCreate.actor, {
        sourceProjectId: src.projectId,
        clientId: src.clientId,
        name: "N",
      }),
    ).toBe("MISSING_PREREQUISITE");
  });

  it("the source must be visible and the target client active and in the actor's client scope", async () => {
    const src = await richSource();
    const own = await employeeWith(withProjectScope(FULL, "own"), "Own Dup");
    expect(
      await errorCode(
        duplicateProject(own.actor, {
          sourceProjectId: src.projectId,
          clientId: src.clientId,
          name: "X",
        }),
      ),
    ).toBe("NOT_FOUND");

    const ownClients = await employeeWith(
      [...FULL.filter(([k]) => k !== "clients.view"), ["clients.view", "own"]],
      "Own Clients",
    );
    expect(
      await errorCode(
        duplicateProject(ownClients.actor, {
          sourceProjectId: src.projectId,
          clientId: src.clientId,
          name: "Y",
        }),
      ),
    ).toBe("NOT_FOUND");

    const inactive = await makeClient(boss.actor, { name: "Paused Client" });
    await deactivateClient(boss.actor, {
      clientId: inactive.clientId,
      expectedVersion: 1,
    });
    expect(
      await errorCode(
        duplicateProject(boss.actor, {
          sourceProjectId: src.projectId,
          clientId: inactive.clientId,
          name: "Z",
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("client-specific content to a different client needs explicit confirmation", async () => {
    const src = await richSource();
    const other = await makeClient(boss.actor, { name: "Other Client" });
    for (const option of [
      "description",
      "clientNotes",
      "internalNotes",
      "links",
    ]) {
      expect(
        await refused(boss.actor, {
          sourceProjectId: src.projectId,
          clientId: other.clientId,
          name: "Cross",
          copy: [option],
        }),
        option,
      ).toBe("CONFLICT");
    }
    try {
      await duplicateProject(boss.actor, {
        sourceProjectId: src.projectId,
        clientId: other.clientId,
        name: "Cross",
        copy: ["description", "pricing"],
      });
      expect.unreachable();
    } catch (e) {
      expect((e as AppError).code).toBe("CONFLICT");
      expect((e as AppError).details).toMatchObject({
        reason: "cross_client_copy",
        options: ["description"],
      });
    }
    // Non-client-specific options need no confirmation.
    await duplicateProject(boss.actor, {
      sourceProjectId: src.projectId,
      clientId: other.clientId,
      name: "Cross 1",
      copy: ["pricing"],
    });
    const r = await duplicateProject(boss.actor, {
      sourceProjectId: src.projectId,
      clientId: other.clientId,
      name: "Cross 2",
      copy: ["description"],
      confirmCrossClientCopy: true,
    });
    expect((await getProject(boss.actor, r.projectId)).description).toBe(
      "Source description",
    );
  });

  it("the new project's audit never names the source; the source records the copy", async () => {
    const src = await richSource();
    const r = await duplicateProject(boss.actor, {
      sourceProjectId: src.projectId,
      clientId: src.clientId,
      name: "Audited copy",
      copy: ["description", "pricing"],
    });
    const created = await projectAudit(r.projectId);
    expect(created.map((a) => a.action)).toEqual(["project.duplicated"]);
    expect(blob(created)).not.toContain(src.projectId);
    expect(blob(created)).not.toContain("Source description");
    const source = await projectAudit(src.projectId);
    expect(source.at(-1)).toMatchObject({
      action: "project.duplicate_created",
      after: { newProjectId: r.projectId },
    });
  });

  it("duplicating an archived project is allowed (it reads only)", async () => {
    const src = await makeProject(boss.actor);
    const v = await moveTo(boss.actor, src.projectId, "Completed");
    await archiveProject(boss.actor, {
      projectId: src.projectId,
      expectedVersion: v,
    });
    const r = await duplicateProject(boss.actor, {
      sourceProjectId: src.projectId,
      clientId: src.clientId,
      name: "From archive",
    });
    expect((await projectRow(r.projectId)).archivedAt).toBeNull();
    const links = await db
      .select()
      .from(projectLink)
      .where(eq(projectLink.projectId, r.projectId));
    expect(links).toEqual([]);
  });
});
