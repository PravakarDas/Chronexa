// Record-scope SQL for tags, on the unaliased `tag` table (queries using it
// must not alias it). Plain SQL builders: the Projects and Tasks conditions
// come from their own scope SQL with the actor's grants passed in through
// ScopeSubject.grantScope, so nothing recurses. No other module references
// Tags.
import { type SQL, and, isNull, or, sql } from "drizzle-orm";
import type { ScopeSubject } from "@/server/core/registry/types";
import { task } from "../tasks/schema";
import { visibleProjectOf } from "../tasks/scope-sql";
import { taskVisibleCondition } from "../timesheets/scope-sql";
import { tag, tagDeveloper } from "./schema";

/** tags "own": the employee is one of the selected developers. */
export function ownTags(userId: string): SQL {
  return sql`exists (select 1 from ${tagDeveloper} where ${tagDeveloper.tagId} = ${tag.id} and ${tagDeveloper.userId} = ${userId})`;
}

/** The "assigned" part: tags of projects they own or are on the team of. */
export function assignedTags(userId: string): SQL {
  return visibleProjectOf(tag.projectId, userId, "assigned")!;
}

/**
 * The base of every tags scope (All included): the project is inside the
 * actor's projects.view scope and, for a task-linked tag, the task inside
 * their tasks.view scope. Without task access, or with Tasks disabled,
 * task-linked tags are hidden whole. undefined = no limit.
 */
export function visibleTags(subject: ScopeSubject): SQL | undefined {
  const projects = subject.grantScope("projects.view");
  const inTask = taskVisibleCondition(
    subject.userId,
    subject.grantScope("tasks.view"),
    projects,
  );
  return and(
    visibleProjectOf(tag.projectId, subject.userId, projects),
    inTask === undefined
      ? undefined
      : or(
          isNull(tag.taskId),
          sql`exists (select 1 from ${task} where ${task.id} = ${tag.taskId} and ${inTask})`,
        ),
  );
}
