import Link from "next/link";
import { Notice, Section } from "@/features/finance/components/figures";
import type { Ref } from "@/features/finance/components/ledger-forms";
import type { TagFormContext } from "@/server/modules/tags/options-service";
import type { listTags } from "@/server/modules/tags/tag-service";
import { NewTagButton } from "./tag-forms";
import { TagsTable, TaskAccessNotice } from "./tags-table";

/** Tags of one project or task, as the server gave them to this viewer. */
export function TagsTab({
  project,
  task,
  tags,
  create,
  allTasks,
  archived,
}: {
  project: Ref;
  task?: Ref;
  tags: Awaited<ReturnType<typeof listTags>>;
  /** null: the viewer cannot create tags here. */
  create: TagFormContext | null;
  allTasks: boolean;
  archived: boolean;
}) {
  return (
    <Section
      id="tags"
      title="Tags"
      actions={
        create && <NewTagButton context={create} project={project} task={task} />
      }
    >
      {archived && <Notice>Archived: tags are read-only here.</Notice>}
      {!task && <TaskAccessNotice allTasks={allTasks} />}
      <TagsTable rows={tags.rows} showProject={false} empty="No tags." />
      {tags.hasMore && (
        <p className="text-sm">
          Only the newest {tags.rows.length} are shown.{" "}
          <Link
            href={`/tags?project=${project.id}${task ? `&task=${task.id}` : ""}`}
            className="underline"
          >
            Show all
          </Link>
        </p>
      )}
    </Section>
  );
}
