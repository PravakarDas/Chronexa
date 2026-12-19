// Shared setup for the Tags tests. Synthetic data only (example.test).
//
// Tags is disabled by default and the test reset truncates module_setting:
// tagWorld() enables it BEFORE loading any actor (actors carry their
// enabled modules).
import { randomUUID } from "node:crypto";
import { pool } from "@/db";
import type { Actor } from "@/server/core/authz/actor";
import type { Scope } from "@/server/core/registry/types";
import { FULL, makeProject, makeZohoApp } from "../../projects/tests/helpers";
import {
  TASKS_ALL,
  employeeWith,
  onTeam,
} from "../../tasks/tests/service-helpers";
import { addRate } from "../rule-service";
import type { TagStatus } from "../schema";
import { changeTagStatus } from "../status-service";
import { createTag } from "../tag-service";

export { employeeWith, makeProject, makeZohoApp, onTeam };

export type Grants = ReadonlyArray<readonly [string, Scope | null]>;

export async function setModule(key: string, enabled: boolean) {
  await pool.query(
    `insert into module_setting (module_key, enabled) values ($1, $2)
     on conflict (module_key) do update set enabled = excluded.enabled`,
    [key, enabled],
  );
}

/** Every Tags action; scoped ones at `scope`; no field groups. */
export function tagsAt(scope: "assigned" | "all"): Grants {
  return [
    ["tags.view", scope],
    ["tags.create", scope],
    ["tags.update", scope],
    ["tags.change_status", scope],
    ["tags.correct_commissions", scope],
    ["tags.view_activity", scope],
    ["tags.manage_rules", null],
    ["tags.view_reports", null],
    ["tags.view_own_commissions", null],
  ];
}

export const fieldEdit = (...groups: string[]): Grants =>
  groups.map((g) => [`tags.fields.${g}.edit`, null] as const);
export const fieldRead = (...groups: string[]): Grants =>
  groups.map((g) => [`tags.fields.${g}.read`, null] as const);

export const TAG_FIELDS = fieldEdit(
  "customer",
  "notes",
  "developers",
  "commissions",
);

/** Projects, clients, tasks and Tags at All, every field group, settings. */
export const TAG_BOSS: Grants = [
  ...FULL,
  ...TASKS_ALL,
  ...tagsAt("all"),
  ...TAG_FIELDS,
  ["settings.view", null],
  ["settings.manage", null],
];

export interface TagWorld {
  boss: Awaited<ReturnType<typeof employeeWith>>;
  projectId: string;
  clientId: string;
  applicationId: string;
  /** Two developers on the project team, in id order. */
  devs: [string, string];
}

/** Enables Tags; a project with two developers; a global rate of 30 USD. */
export async function tagWorld(rate: string | null = "30"): Promise<TagWorld> {
  await setModule("tags", true);
  const boss = await employeeWith(TAG_BOSS, "Tag Boss");
  const { projectId, clientId } = await makeProject(boss.actor);
  const applicationId = await makeZohoApp(boss.actor);
  const ids = [await developer(projectId), await developer(projectId)].sort();
  if (rate !== null) await rateFrom(boss.actor, null, rate, "2026-01-01");
  return {
    boss,
    projectId,
    clientId,
    applicationId,
    devs: [ids[0], ids[1]],
  };
}

/** An employee on the project team; no permissions. */
export async function developer(projectId: string, name = "Synthetic Dev") {
  const e = await employeeWith([], name);
  await onTeam(projectId, e.user.id);
  return e.user.id;
}

export const rateFrom = async (
  actor: Actor,
  zohoApplicationId: string | null,
  amount: string | null,
  effectiveFrom: string,
) =>
  (await addRate(actor, { zohoApplicationId, amount, effectiveFrom })).ruleId;

let customer = 0;
export const email = () => `customer${(customer += 1)}@example.test`;

export function tagInput(w: TagWorld, over: Record<string, unknown> = {}) {
  return {
    requestId: randomUUID(),
    projectId: w.projectId,
    customerEmail: email(),
    zohoApplicationId: w.applicationId,
    requestedOn: "2026-02-10",
    developerUserIds: w.devs,
    ...over,
  };
}

/** Creates a tag as the boss, confirming any duplicate warning. */
export async function newTag(
  w: TagWorld,
  over: Record<string, unknown> = {},
): Promise<string> {
  const input = tagInput(w, over);
  let r = await createTag(w.boss.actor, input);
  if (r.needsConfirmation) {
    r = await createTag(w.boss.actor, {
      ...input,
      confirmationToken: r.confirmationToken,
    });
  }
  return r.tagId!;
}

export async function tagRow(id: string) {
  const { rows } = await pool.query(
    `select status, status_date::text, requested_on::text, status_reason, notes,
            customer_email, task_id, zoho_application_id, version
       from tag where id = $1`,
    [id],
  );
  return rows[0];
}

/** Moves a tag to a status, with the current version. */
export async function move(
  actor: Actor,
  tagId: string,
  status: TagStatus,
  effectiveOn: string | null = "2026-02-12",
  over: Record<string, unknown> = {},
) {
  return changeTagStatus(actor, {
    tagId,
    expectedVersion: (await tagRow(tagId)).version,
    status,
    effectiveOn: status === "pending" ? null : effectiveOn,
    reason:
      status === "tagged" || status === "tagged_before"
        ? null
        : "Synthetic reason",
    ...over,
  });
}

/** A tag already tagged on 2026-02-12. */
export async function taggedTag(
  w: TagWorld,
  over: Record<string, unknown> = {},
) {
  const id = await newTag(w, over);
  await move(w.boss.actor, id, "tagged");
  return id;
}

export interface LedgerRow {
  id: string;
  kind: string;
  cause: string;
  amount: string;
  entry_date: string;
  rule_id: string;
  reverses_id: string | null;
  replaces_id: string | null;
  shares: Record<string, string>;
}

/** The commission ledger of a tag, in recording order. */
export async function ledger(tagId: string): Promise<LedgerRow[]> {
  const { rows } = await pool.query(
    `select c.id, c.kind::text, c.cause::text, round(c.amount, 2)::text as amount,
            c.entry_date::text, c.rule_id, c.reverses_id, c.replaces_id,
            (select jsonb_object_agg(s.user_id, round(s.amount, 2)::text)
               from tag_commission_share s where s.commission_id = c.id) as shares
       from tag_commission c where c.tag_id = $1
      order by c.created_at, c.kind desc`,
    [tagId],
  );
  return rows;
}

/** Sum of every ledger row of a tag. */
export async function net(tagId: string): Promise<number> {
  const { rows } = await pool.query(
    "select coalesce(sum(amount), 0)::float8 as n from tag_commission where tag_id = $1",
    [tagId],
  );
  return rows[0].n;
}

export async function developersOnTag(tagId: string): Promise<string[]> {
  const { rows } = await pool.query(
    "select user_id from tag_developer where tag_id = $1 order by user_id",
    [tagId],
  );
  return rows.map((r) => r.user_id);
}

/** Everything stored about a tag: a refused write must leave it equal. */
export async function tagSnapshot(tagId: string) {
  const { rows } = await pool.query(
    `select to_jsonb(t) as tag,
            (select jsonb_agg(h order by h.changed_at, h.id)
               from tag_status_change h where h.tag_id = t.id) as history,
            (select jsonb_agg(a order by a.id)
               from audit_log a where a.entity_id = t.id::text) as audit
       from tag t where t.id = $1`,
    [tagId],
  );
  return {
    ...rows[0],
    developers: await developersOnTag(tagId),
    ledger: await ledger(tagId),
  };
}

/** Audit actions recorded for an entity, oldest first. */
export async function auditActions(entityId: string): Promise<string[]> {
  const { rows } = await pool.query(
    "select action from audit_log where entity_id = $1 order by occurred_at, action",
    [entityId],
  );
  return rows.map((r) => r.action);
}

export async function countOf(table: "tag" | "tag_commission") {
  const { rows } = await pool.query(`select count(*)::int as n from ${table}`);
  return rows[0].n as number;
}
