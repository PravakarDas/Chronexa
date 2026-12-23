import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PageHeader } from "@/features/access/components/page-header";
import { ClientActivity } from "@/features/clients/components/client-activity";
import { ClientContacts } from "@/features/clients/components/client-contacts";
import {
  type ClientDetailData,
  ClientHeaderBadges,
  ClientLifecycleActions,
  ClientOverview,
} from "@/features/clients/components/client-detail";
import { ClientNotes } from "@/features/clients/components/client-notes";
import { ClientPortalTab } from "@/features/portal-admin/components/client-portal-tab";
import { ClientProjects } from "@/features/projects/components/client-projects";
import { can } from "@/server/core/authz/authorize";
import { isAppError } from "@/server/core/authz/errors";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import { listClientActivity } from "@/server/modules/clients/activity-service";
import { clientFormOptions, getClient } from "@/server/modules/clients/client-service";
import { getClientPortal } from "@/server/modules/portal/access-service";
import { listProjects } from "@/server/modules/projects/project-service";

export const metadata: Metadata = { title: "Client" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Tabs are listed in one place so later modules (payments, meetings,
// reports) can add theirs when they exist. No placeholder tabs or figures
// are shown before then.
const TABS = ["overview", "contacts", "projects", "portal", "notes", "activity"] as const;
type Tab = (typeof TABS)[number];

function first(v: string | string[] | undefined) {
  return Array.isArray(v) ? v[0] : v;
}

export default async function ClientPage({
  params,
  searchParams,
}: {
  params: Promise<{ clientId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { clientId } = await params;
  const sp = await searchParams;
  const { actor } = await requirePagePermission("clients.view");
  if (!UUID.test(clientId)) notFound();

  // Out-of-scope clients are NOT_FOUND, exactly like missing ones.
  const c = await getClient(actor, clientId).catch((err) => {
    if (isAppError(err) && (err.code === "NOT_FOUND" || err.code === "VALIDATION")) notFound();
    throw err;
  });

  const pageOf = (v: string | undefined) => Math.min(10_000, Math.max(1, Number.parseInt(v ?? "1", 10) || 1));
  const activityOf = (input: { page: number; portalOnly?: boolean }) =>
    c.allowed.viewActivity
      ? listClientActivity(actor, { clientId: c.id, ...input }).catch((err) => {
          // view_activity may have a narrower scope than view.
          if (isAppError(err) && err.code === "NOT_FOUND") return null;
          throw err;
        })
      : null;
  const activity = await activityOf({ page: pageOf(first(sp.page)) });
  // Portal: portal.view (Portal module enabled) for this visible client.
  const portal = can(actor, "portal.view") ? await getClientPortal(actor, c.id) : null;
  const portalActivity = portal ? await activityOf({ page: pageOf(first(sp.ppage)), portalOnly: true }) : null;
  const options = c.allowed.update ? await clientFormOptions(actor) : null;
  // Only projects inside the viewer's projects.view scope (none without it).
  const projects = can(actor, "projects.view")
    ? await listProjects(actor, { clientId: c.id, archive: "all", sort: "updatedAt", dir: "desc" })
    : null;

  // Serialized props for the client components. Internal notes and contacts
  // are taken out here (they go only to their own tabs), and masked fields
  // are already absent from `c`, so they cannot reach the browser through
  // the overview.
  const {
    internalNotes,
    contacts,
    archivedAt,
    deactivatedAt,
    createdAt,
    updatedAt,
    ...overview
  } = c;
  const data: ClientDetailData = {
    ...overview,
    archivedAt: archivedAt?.toISOString() ?? null,
    deactivatedAt: deactivatedAt?.toISOString() ?? null,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
  };

  const available: Tab[] = TABS.filter(
    (t) =>
      (t !== "notes" || c.fields.notesRead) &&
      (t !== "activity" || activity !== null) &&
      (t !== "projects" || projects !== null) &&
      (t !== "portal" || portal !== null),
  );
  const requested = first(sp.tab) as Tab | undefined;
  const tab: Tab = requested && available.includes(requested) ? requested : "overview";

  return (
    <div className="space-y-4">
      <Link href="/clients" className="text-sm text-muted-foreground hover:underline">
        ← Clients
      </Link>
      <PageHeader title={c.name} description={<ClientHeaderBadges c={data} />}>
        <ClientLifecycleActions c={data} />
      </PageHeader>

      <Tabs defaultValue={tab}>
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="contacts">Contacts ({contacts.filter((x) => x.status === "active").length})</TabsTrigger>
          {projects && <TabsTrigger value="projects">Projects ({projects.total})</TabsTrigger>}
          {portal && <TabsTrigger value="portal">Portal</TabsTrigger>}
          {c.fields.notesRead && <TabsTrigger value="notes">Internal notes</TabsTrigger>}
          {activity && <TabsTrigger value="activity">Activity</TabsTrigger>}
        </TabsList>
        <TabsContent value="overview" className="pt-2">
          <ClientOverview c={data} options={options} />
        </TabsContent>
        <TabsContent value="contacts" className="pt-2">
          <ClientContacts
            clientId={c.id}
            contacts={contacts}
            canManage={c.allowed.manageContacts}
            contactRead={c.fields.contactRead}
            contactEdit={c.fields.contactEdit}
            archived={c.archived}
          />
        </TabsContent>
        {projects && (
          <TabsContent value="projects" className="pt-2">
            <ClientProjects
              clientId={c.id}
              rows={projects.rows}
              total={projects.total}
              canCreate={c.allowed.createProject}
            />
          </TabsContent>
        )}
        {portal && (
          <TabsContent value="portal" className="space-y-6 pt-2">
            <ClientPortalTab
              clientId={c.id}
              portal={{
                ...portal,
                access: portal.access.map((a) => ({
                  ...a,
                  grantedAt: a.grantedAt.toISOString(),
                  activationEmailSentAt: a.activationEmailSentAt?.toISOString() ?? null,
                  lastLoginAt: a.lastLoginAt?.toISOString() ?? null,
                })),
              }}
            />
            {portalActivity && (
              <ClientActivity
                rows={portalActivity.rows}
                page={portalActivity.page}
                total={portalActivity.total}
                pageSize={portalActivity.pageSize}
                basePath={`/clients/${c.id}`}
                tab="portal"
                pageKey="ppage"
              />
            )}
          </TabsContent>
        )}
        {c.fields.notesRead && (
          <TabsContent value="notes" className="pt-2">
            <ClientNotes
              clientId={c.id}
              version={c.version}
              notes={internalNotes ?? null}
              canEdit={c.fields.notesEdit && c.allowed.update}
            />
          </TabsContent>
        )}
        {activity && (
          <TabsContent value="activity" className="pt-2">
            <ClientActivity
              rows={activity.rows}
              page={activity.page}
              total={activity.total}
              pageSize={activity.pageSize}
              basePath={`/clients/${c.id}`}
            />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}
