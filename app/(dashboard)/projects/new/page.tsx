import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import { ProjectForm } from "@/features/projects/components/project-form";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { appRegistry } from "@/server/core/registry";
import { fieldAccess, projectFormOptions } from "@/server/modules/projects/project-service";

export const metadata: Metadata = { title: "New project" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function NewProjectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { actor } = await requirePagePermission("projects.create");
  const options = await projectFormOptions(actor);
  const fields = fieldAccess(actor, appRegistry);
  const clientParam = Array.isArray(sp.clientId) ? sp.clientId[0] : sp.clientId;
  // Only a client from the actor's own options can be pre-selected.
  const initialClientId = clientParam && UUID.test(clientParam) ? clientParam : undefined;

  return (
    <div className="space-y-6">
      <PageHeader
        title="New project"
        description={
          <>
            The project gets the next project code and starts in the default status.{" "}
            <Link href="/projects" className="underline underline-offset-4">
              Back to projects
            </Link>
          </>
        }
      />
      <ProjectForm
        mode="create"
        options={options}
        initialClientId={initialClientId}
        notesEdit={fields.notesEdit}
        canManageVisibility={can(actor, "projects.manage_visibility")}
        currentUserId={actor.userId}
      />
    </div>
  );
}
