"use client";

import { IconLock } from "@tabler/icons-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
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
import { ChangeRoleDialog } from "@/features/access/components/employees-table";
import { formatUtc } from "@/features/access/lib/labels";
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import { useServerAction } from "@/features/access/lib/use-server-action";
import {
  activateEmployeeAction,
  deactivateEmployeeAction,
  resendInvitationAction,
  revokeInvitationAction,
} from "@/server/modules/employees/actions";
import type { EmployeeListStatus } from "@/server/modules/employees/validation";
import { EmployeeForm } from "./employee-form";
import { EmployeeStatusBadge } from "./employee-status-badge";

/** Plain data from the server page (dates already serialised). */
export interface EmployeeDetailData {
  userId: string;
  name: string;
  email: string;
  status: "active" | "inactive" | "invited";
  displayStatus: EmployeeListStatus;
  isProtected: boolean;
  isSelf: boolean;
  jobTitle: string | null;
  department: string | null;
  phone: string | null;
  employeeCode: string | null;
  startDate: string | null;
  deactivatedAt: string | null;
  createdAt: string;
  version: number;
  role: { id: string; name: string };
  hasPassword: boolean;
  activeSessions: number;
  invitation: {
    expiresAt: string;
    expired: boolean;
    lastSentAt: string | null;
    lastSendFailed: boolean;
  } | null;
  /** What deactivating changes (C3), when the viewer may deactivate. */
  deactivation: {
    needsReplacement: boolean;
    canChooseReplacement: boolean;
    ownedProjects?: number;
    replacementOptions: { value: string; label: string }[];
    tasks?: { openTasks: number; currentAssignments: number };
  } | null;
  allowed: {
    update: boolean;
    changeEmail: boolean;
    assignRole: boolean;
    invite: boolean;
    deactivate: boolean;
    activate: boolean;
  };
}

type Confirm = "deactivate" | "activate" | "revoke" | null;

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-4 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="col-span-2 break-words">{value ?? <span className="text-muted-foreground">—</span>}</dd>
    </div>
  );
}

export function EmployeeHeaderBadges({ e }: { e: EmployeeDetailData }) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <EmployeeStatusBadge status={e.displayStatus} sendFailed={e.invitation?.lastSendFailed} />
      {e.isSelf && <Badge variant="outline">You</Badge>}
      {e.isProtected && (
        <Badge title="Protected administrator account">
          <IconLock className="size-3" aria-hidden />
          Protected
        </Badge>
      )}
    </span>
  );
}

export function EmployeeActions({
  e,
  assignableRoles,
}: {
  e: EmployeeDetailData;
  assignableRoles: { id: string; name: string; description: string | null }[];
}) {
  const { run, isPending } = useServerAction();
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [changingRole, setChangingRole] = useState(false);
  const [replacement, setReplacement] = useState("");
  const a = e.allowed;
  const d = e.deactivation;
  const blocked = !!d?.needsReplacement && !d.canChooseReplacement;

  async function resend() {
    const res = await run(() => resendInvitationAction({ employeeUserId: e.userId }), {});
    if (res.ok) {
      if (res.data.sent) toast.success("A new invitation was sent. Earlier links no longer work.");
      else toast.warning("A new invitation was created, but the email could not be sent.");
    }
  }

  const copy: Record<Exclude<Confirm, null>, { title: string; body: string; cta: string }> = {
    deactivate: {
      title: "Deactivate employee",
      body:
        e.status === "invited"
          ? `${e.name} will lose access and their invitation link will stop working.`
          : `${e.name} will lose access immediately and be signed out of every session (${e.activeSessions} active).`,
      cta: "Deactivate",
    },
    activate: {
      title: "Activate employee",
      body: e.hasPassword
        ? `${e.name} will be able to sign in again with their existing password.`
        : `${e.name} never set a password. They will return to "invitation pending"; send them a new invitation.`,
      cta: "Activate",
    },
    revoke: {
      title: "Cancel invitation",
      body: `The invitation link sent to ${e.email} will stop working. You can send a new one later.`,
      cta: "Cancel invitation",
    },
  };

  async function onConfirm() {
    const kind = confirm;
    setConfirm(null);
    if (kind === "deactivate") {
      await run(
        () =>
          deactivateEmployeeAction({
            employeeUserId: e.userId,
            expectedVersion: e.version,
            ...(d?.needsReplacement ? { replacementOwnerUserId: replacement } : {}),
          }),
        { success: "Employee deactivated. Their sessions were revoked." },
      );
    } else if (kind === "activate") {
      await run(
        () => activateEmployeeAction({ employeeUserId: e.userId, expectedVersion: e.version }),
        { success: "Employee activated." },
      );
    } else if (kind === "revoke") {
      await run(() => revokeInvitationAction({ employeeUserId: e.userId }), {
        success: "Invitation cancelled.",
      });
    }
  }

  const any = a.assignRole || a.invite || a.deactivate || a.activate;
  if (!any) return null;

  return (
    <div className="flex flex-wrap gap-2">
      {a.invite && (
        <Button variant="outline" size="sm" disabled={isPending} onClick={resend}>
          {e.invitation && !e.invitation.expired ? "Resend invitation" : "Send new invitation"}
        </Button>
      )}
      {a.invite && e.invitation && !e.invitation.expired && (
        <Button variant="outline" size="sm" disabled={isPending} onClick={() => setConfirm("revoke")}>
          Cancel invitation
        </Button>
      )}
      {a.assignRole && (
        <Button variant="outline" size="sm" disabled={isPending} onClick={() => setChangingRole(true)}>
          Change role
        </Button>
      )}
      {a.activate && (
        <Button size="sm" disabled={isPending} onClick={() => setConfirm("activate")}>
          Activate
        </Button>
      )}
      {a.deactivate && (
        <Button variant="destructive" size="sm" disabled={isPending} onClick={() => setConfirm("deactivate")}>
          Deactivate
        </Button>
      )}

      <AlertDialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          {confirm && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>{copy[confirm].title}</AlertDialogTitle>
                <AlertDialogDescription>{copy[confirm].body}</AlertDialogDescription>
              </AlertDialogHeader>
              {confirm === "deactivate" && d && (
                <div className="space-y-3 text-sm">
                  {d.needsReplacement &&
                    (d.canChooseReplacement ? (
                      <div className="space-y-2">
                        <p>
                          {e.name} owns{" "}
                          {d.ownedProjects === undefined
                            ? "projects"
                            : d.ownedProjects === 1
                              ? "1 project"
                              : `${d.ownedProjects} projects`}{" "}
                          that are not archived. Choose an active employee to become their owner; their open tasks in
                          those projects pass to that person too. Each project can be reassigned later.
                        </p>
                        <OptionCombobox
                          ariaLabel="Replacement project owner"
                          value={replacement}
                          onChange={setReplacement}
                          options={d.replacementOptions.map((o) => ({ ...o, active: true }))}
                          placeholder="Choose the new project owner"
                          searchPlaceholder="Search employees…"
                          emptyText="No other active employees."
                          allowClear={false}
                          disabled={isPending}
                        />
                      </div>
                    ) : (
                      <p role="alert" className="text-destructive">
                        Transfer this employee&apos;s projects to an active owner first. Choosing a new project owner
                        needs permission to edit all projects.
                      </p>
                    ))}
                  <p className="text-muted-foreground">
                    {d.tasks
                      ? `${d.tasks.openTasks === 1 ? "1 open task passes" : `${d.tasks.openTasks} open tasks pass`} to the project owners, and ${
                          d.tasks.currentAssignments === 1
                            ? "1 task assignment ends"
                            : `${d.tasks.currentAssignments} task assignments end`
                        }.`
                      : "Their open tasks pass to the project owners, and their task assignments end."}{" "}
                    Archived projects are not changed. Their project team assignments stay as they are.
                  </p>
                </div>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel>Back</AlertDialogCancel>
                <AlertDialogAction
                  onClick={onConfirm}
                  disabled={confirm === "deactivate" && (blocked || (!!d?.needsReplacement && !replacement))}
                >
                  {copy[confirm].cta}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
      <ChangeRoleDialog
        employee={
          changingRole
            ? { userId: e.userId, name: e.name, roleId: e.role.id, roleName: e.role.name }
            : null
        }
        roles={assignableRoles}
        onClose={() => setChangingRole(false)}
      />
    </div>
  );
}

export function EmployeeProfile({ e }: { e: EmployeeDetailData }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <EmployeeForm
        mode="edit"
        employeeUserId={e.userId}
        version={e.version}
        emailEditable={e.allowed.changeEmail}
        initial={{
          name: e.name,
          email: e.email,
          jobTitle: e.jobTitle ?? "",
          department: e.department ?? "",
          phone: e.phone ?? "",
          employeeCode: e.employeeCode ?? "",
          startDate: e.startDate ?? "",
        }}
        onDone={() => setEditing(false)}
      />
    );
  }
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle className="text-base">Profile</CardTitle>
          {e.allowed.update && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <Row label="Full name" value={e.name} />
            <Row label="Work email" value={e.email} />
            <Row label="Job title" value={e.jobTitle} />
            <Row label="Department" value={e.department} />
            <Row label="Phone" value={e.phone} />
            <Row label="Employee code" value={e.employeeCode} />
            <Row label="Start date" value={e.startDate} />
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Access</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="divide-y">
            <Row
              label="Role"
              value={
                <Link href={`/admin/roles/${e.role.id}`} className="hover:underline">
                  {e.role.name}
                </Link>
              }
            />
            <Row
              label="Status"
              value={<EmployeeStatusBadge status={e.displayStatus} sendFailed={e.invitation?.lastSendFailed} />}
            />
            <Row label="Password set" value={e.hasPassword ? "Yes" : "No"} />
            <Row label="Active sessions" value={String(e.activeSessions)} />
            {e.invitation && (
              <>
                <Row
                  label="Invitation"
                  value={
                    e.invitation.expired
                      ? `Expired ${formatUtc(e.invitation.expiresAt)}`
                      : `Expires ${formatUtc(e.invitation.expiresAt)}`
                  }
                />
                <Row
                  label="Last sent"
                  value={
                    e.invitation.lastSendFailed
                      ? "Email could not be sent"
                      : e.invitation.lastSentAt
                        ? formatUtc(e.invitation.lastSentAt)
                        : null
                  }
                />
              </>
            )}
            {e.status === "invited" && !e.invitation && (
              <Row label="Invitation" value="None open. Send a new invitation." />
            )}
            {e.deactivatedAt && <Row label="Deactivated" value={formatUtc(e.deactivatedAt)} />}
            <Row label="Created" value={formatUtc(e.createdAt)} />
          </dl>
        </CardContent>
      </Card>
    </div>
  );
}
