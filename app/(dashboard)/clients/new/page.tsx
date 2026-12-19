import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import { ClientForm } from "@/features/clients/components/client-form";
import { can } from "@/server/core/authz/authorize";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { clientFormOptions, fieldAccess } from "@/server/modules/clients/client-service";

export const metadata: Metadata = { title: "New client" };

export default async function NewClientPage() {
  const { actor } = await requirePagePermission("clients.create");
  const options = await clientFormOptions(actor);
  const fields = fieldAccess(actor);

  return (
    <div className="space-y-6">
      <PageHeader
        title="New client"
        description={
          <>
            Only the type and name are required. No email is sent unless you enable the client portal.{" "}
            <Link href="/clients" className="underline underline-offset-4">
              Back to clients
            </Link>
          </>
        }
      />
      <ClientForm
        mode="create"
        options={options}
        fields={{ notesEdit: fields.notesEdit, contactEdit: fields.contactEdit }}
        canAddContact={can(actor, "clients.manage_contacts")}
        canEnablePortal={can(actor, "portal.manage_access")}
        currentUserId={actor.userId}
      />
    </div>
  );
}
