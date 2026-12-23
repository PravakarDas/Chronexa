"use client";

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatUtc } from "@/features/access/lib/labels";
import { useServerAction } from "@/features/access/lib/use-server-action";
import {
  activateClientAction,
  archiveClientAction,
  deactivateClientAction,
  restoreClientAction,
} from "@/server/modules/clients/actions";
import { type ClientFormOptions, ClientForm } from "./client-form";
import { CLIENT_TYPE_LABELS, ClientStatusBadge } from "./client-status-badge";

/** Plain data from the server page. Protected values are absent when hidden. */
export interface ClientDetailData {
  id: string;
  code: string;
  type: "individual" | "company";
  name: string;
  countryCode: string | null;
  countryName: string | null;
  countryActive: boolean;
  website: string | null;
  industry: string | null;
  address?: string | null;
  phone?: string | null;
  preferredChannel: { id: string; label: string; active: boolean } | null;
  marketplace: { id: string; label: string; active: boolean } | null;
  clientSince: string | null;
  owner: { userId: string; name: string } | null;
  status: "active" | "inactive";
  archived: boolean;
  archivedAt: string | null;
  deactivatedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  fields: { notesRead: boolean; notesEdit: boolean; contactRead: boolean; contactEdit: boolean };
  allowed: {
    update: boolean;
    changeOwner: boolean;
    manageContacts: boolean;
    activate: boolean;
    deactivate: boolean;
    archive: boolean;
    restore: boolean;
    viewActivity: boolean;
  };
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-4 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="col-span-2 whitespace-pre-line break-words">
        {value === null || value === undefined || value === "" ? <span className="text-muted-foreground">—</span> : value}
      </dd>
    </div>
  );
}

export function ClientHeaderBadges({ c }: { c: ClientDetailData }) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Badge variant="outline" className="font-mono">
        {c.code}
      </Badge>
      <ClientStatusBadge status={c.status} archived={c.archived} />
      <Badge variant="outline">{CLIENT_TYPE_LABELS[c.type]}</Badge>
    </span>
  );
}

type Confirm = "deactivate" | "activate" | "archive" | "restore" | null;

export function ClientLifecycleActions({ c }: { c: ClientDetailData }) {
  const { run, isPending } = useServerAction();
  const [confirm, setConfirm] = useState<Confirm>(null);
  const a = c.allowed;

  const copy: Record<Exclude<Confirm, null>, { title: string; body: string; cta: string; success: string }> = {
    deactivate: {
      title: "Deactivate client",
      body: `${c.name} will be marked inactive: the relationship is paused. Its records stay available and it can be activated again. New projects cannot be created for inactive clients.`,
      cta: "Deactivate",
      success: "Client deactivated.",
    },
    activate: {
      title: "Activate client",
      body: `${c.name} will be marked active again.`,
      cta: "Activate",
      success: "Client activated.",
    },
    archive: {
      title: "Archive client",
      body: `${c.name} becomes read-only and is hidden from lists and selection fields. Nothing is deleted; history and relationships are kept. Its client portal is switched off and stays off after a restore. It can be restored later.`,
      cta: "Archive",
      success: "Client archived.",
    },
    restore: {
      title: "Restore client",
      body: `${c.name} will be restored as inactive. Activate it separately when the relationship resumes.`,
      cta: "Restore",
      success: "Client restored as inactive.",
    },
  };
  const actions = {
    deactivate: deactivateClientAction,
    activate: activateClientAction,
    archive: archiveClientAction,
    restore: restoreClientAction,
  };

  async function onConfirm() {
    const kind = confirm;
    setConfirm(null);
    if (!kind) return;
    await run(() => actions[kind]({ clientId: c.id, expectedVersion: c.version }), {
      success: copy[kind].success,
    });
  }

  const buttons: [Exclude<Confirm, null>, boolean, string][] = [
    ["activate", a.activate, "Activate"],
    ["deactivate", a.deactivate, "Deactivate"],
    ["archive", a.archive, "Archive"],
    ["restore", a.restore, "Restore"],
  ];
  const visible = buttons.filter(([, ok]) => ok);
  if (visible.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2">
      {visible.map(([kind, , label]) => (
        <Button key={kind} variant="outline" disabled={isPending} onClick={() => setConfirm(kind)}>
          {label}
        </Button>
      ))}
      <AlertDialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          {confirm && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{copy[confirm].title}</AlertDialogTitle>
                <AlertDialogDescription>{copy[confirm].body}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={onConfirm}>{copy[confirm].cta}</AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Adds the client's current (possibly inactive) value so the edit form can show it. */
function withCurrent(
  opts: ClientFormOptions["countries"],
  current: { value: string; label: string; active: boolean } | null,
) {
  if (!current || opts.some((o) => o.value === current.value)) return opts;
  return [...opts, current];
}

export function ClientOverview({ c, options }: { c: ClientDetailData; options: ClientFormOptions | null }) {
  const [editing, setEditing] = useState(false);

  if (editing && options) {
    const formOptions: ClientFormOptions = {
      countries: withCurrent(
        options.countries,
        c.countryCode ? { value: c.countryCode, label: c.countryName ?? c.countryCode, active: c.countryActive } : null,
      ),
      marketplaces: withCurrent(
        options.marketplaces,
        c.marketplace ? { value: c.marketplace.id, label: c.marketplace.label, active: c.marketplace.active } : null,
      ),
      channels: withCurrent(
        options.channels,
        c.preferredChannel
          ? { value: c.preferredChannel.id, label: c.preferredChannel.label, active: c.preferredChannel.active }
          : null,
      ),
      owners: options.owners
        ? withCurrent(options.owners, c.owner ? { value: c.owner.userId, label: c.owner.name, active: false } : null)
        : null,
    };
    return (
      <Card>
        <CardHeader>
          <CardTitle>Edit client</CardTitle>
        </CardHeader>
        <CardContent>
          <ClientForm
            mode="edit"
            clientId={c.id}
            version={c.version}
            initial={{
              type: c.type,
              name: c.name,
              countryCode: c.countryCode ?? "",
              website: c.website ?? "",
              industry: c.industry ?? "",
              address: c.address ?? "",
              phone: c.phone ?? "",
              preferredChannelId: c.preferredChannel?.id ?? "",
              marketplaceId: c.marketplace?.id ?? "",
              clientSince: c.clientSince ?? "",
              ownerUserId: c.owner?.userId ?? "",
            }}
            options={formOptions}
            fields={c.fields}
            canChangeOwner={c.allowed.changeOwner}
            onDone={() => setEditing(false)}
          />
        </CardContent>
      </Card>
    );
  }

  const ref = (r: { label: string; active: boolean } | null) =>
    r ? (
      <>
        {r.label}
        {!r.active && <span className="text-muted-foreground"> (inactive)</span>}
      </>
    ) : null;

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>Profile</CardTitle>
          {c.allowed.update && options && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <Row label="Type" value={CLIENT_TYPE_LABELS[c.type]} />
            <Row
              label="Country"
              value={
                c.countryName ? (
                  <>
                    {c.countryName}
                    {!c.countryActive && <span className="text-muted-foreground"> (inactive)</span>}
                  </>
                ) : null
              }
            />
            <Row
              label="Website"
              value={
                c.website ? (
                  <a href={c.website} target="_blank" rel="noopener noreferrer nofollow" className="underline underline-offset-4">
                    {c.website}
                  </a>
                ) : null
              }
            />
            <Row label="Industry" value={c.industry} />
            <Row label="Client since" value={c.clientSince} />
            <Row label="Source or marketplace" value={ref(c.marketplace)} />
            <Row label="Preferred contact channel" value={ref(c.preferredChannel)} />
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Contact and ownership</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            {c.fields.contactRead ? (
              <>
                <Row label="Phone" value={c.phone} />
                <Row label="Address" value={c.address} />
              </>
            ) : (
              <Row label="Phone and address" value={<span className="text-muted-foreground">Hidden for your role</span>} />
            )}
            <Row label="Owner" value={c.owner?.name} />
            <Row label="Created" value={formatUtc(c.createdAt)} />
            <Row label="Last changed" value={formatUtc(c.updatedAt)} />
            {c.deactivatedAt && <Row label="Inactive since" value={formatUtc(c.deactivatedAt)} />}
            {c.archivedAt && <Row label="Archived" value={formatUtc(c.archivedAt)} />}
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
