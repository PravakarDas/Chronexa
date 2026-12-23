"use client";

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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatUtc } from "@/features/access/lib/labels";
import { useServerAction } from "@/features/access/lib/use-server-action";
import type { ActionResult } from "@/server/core/action-result";
import {
  addPortalAccessAction,
  deactivatePortalAccessAction,
  disablePortalAction,
  enablePortalAction,
  reactivatePortalAccessAction,
  removePortalAccessAction,
  resendActivationEmailAction,
  revokePortalSessionsAction,
} from "@/server/modules/portal/actions";
import type { PortalAccessStatus, PortalEmailStatus } from "@/server/modules/portal/schema";

/** The portal of one client as serialised for the browser (dates as strings). */
export interface ClientPortalData {
  enabled: boolean;
  archived: boolean;
  clientVersion: number;
  url: string;
  access: {
    id: string;
    /** Absent without access to contact details. */
    email?: string;
    contactName: string | null;
    contactPrimary: boolean;
    status: PortalAccessStatus;
    grantedByName: string | null;
    grantedAt: string;
    activationEmailStatus: PortalEmailStatus;
    activationEmailSentAt: string | null;
    lastLoginAt: string | null;
    version: number;
  }[];
  suggestions: { name: string; email: string }[];
  allowed: { manage: boolean; revokeSessions: boolean };
}

const STATUS_LABELS: Record<PortalAccessStatus, string> = {
  active: "Active",
  inactive: "Deactivated",
  removed: "Removed",
};
const EMAIL_LABELS: Record<PortalEmailStatus, string> = {
  pending: "Not sent yet",
  sent: "Sent",
  failed: "Failed",
};

interface Confirmation {
  title: string;
  description: string;
  action: string;
  success: string;
  run: () => Promise<ActionResult<unknown>>;
}

/** Nothing was lost when the email fails: access stands and it can be resent. */
function warnIfNotSent(sent: boolean | null) {
  if (sent === false)
    toast.warning("The activation email could not be sent. Access is saved; resend the email later.");
}

export function ClientPortalTab({ clientId, portal: p }: { clientId: string; portal: ClientPortalData }) {
  const { run, isPending, error, clearError } = useServerAction();
  const [email, setEmail] = useState("");
  const [confirming, setConfirming] = useState<Confirmation | null>(null);
  const manage = p.allowed.manage;
  const revoke = p.allowed.revokeSessions;
  const client = { clientId, expectedVersion: p.clientVersion };
  const active = p.access.filter((a) => a.status === "active").length;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const res = await run(() => addPortalAccessAction({ clientId, email }), {
      success: "Portal access granted.",
      onSuccess: (d) => warnIfNotSent(d.emailSent),
    });
    if (res.ok) setEmail("");
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            Client portal
            <Badge variant={p.enabled ? "default" : "outline"}>{p.enabled ? "Enabled" : "Disabled"}</Badge>
          </CardTitle>
          {manage &&
            !p.archived &&
            (p.enabled ? (
              <Button
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() =>
                  setConfirming({
                    title: "Disable the client portal?",
                    description:
                      "Every email address below loses access to this client and is signed out of the portal, also from other companies it can open. The list is kept, so enabling the portal again restores the active ones.",
                    action: "Disable portal",
                    success: "Client portal disabled.",
                    run: () => disablePortalAction(client),
                  })
                }
              >
                Disable portal
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={isPending}
                onClick={() =>
                  setConfirming({
                    title: "Enable the client portal?",
                    description: `${
                      active > 0
                        ? `${active} active email address${active === 1 ? "" : "es"} below will have access again. `
                        : ""
                    }The primary contact gets access and an email with the portal address, unless their address is already listed below.`,
                    action: "Enable portal",
                    success: "Client portal enabled.",
                    run: async () => {
                      const res = await enablePortalAction(client);
                      if (res.ok) warnIfNotSent(res.data.emailSent);
                      return res;
                    },
                  })
                }
              >
                Enable portal
              </Button>
            ))}
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          <p>
            <span className="text-muted-foreground">Portal address:</span> <span className="break-all">{p.url}</span>
          </p>
          {p.archived && (
            <p role="status" className="text-muted-foreground">
              This client is archived, so its portal is off. Access can still be deactivated or removed. Restoring the
              client does not turn the portal back on.
            </p>
          )}
        </CardContent>
      </Card>

      {manage && p.enabled && (
        <form onSubmit={add} className="space-y-2" noValidate>
          <Label htmlFor="portal-email">Authorise an email address</Label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="portal-email"
              type="email"
              list="portal-email-contacts"
              maxLength={254}
              autoComplete="off"
              value={email}
              disabled={isPending}
              className="sm:max-w-sm"
              onChange={(e) => {
                clearError();
                setEmail(e.target.value);
              }}
            />
            <datalist id="portal-email-contacts">
              {p.suggestions.map((s) => (
                <option key={s.email} value={s.email}>
                  {s.name}
                </option>
              ))}
            </datalist>
            <Button type="submit" disabled={isPending || !email.trim()}>
              Add and send email
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Access belongs to this address. Adding or editing contacts never grants, moves or ends it.
          </p>
        </form>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Authorised email</TableHead>
              <TableHead>Access</TableHead>
              <TableHead>Activation email</TableHead>
              <TableHead>Last login (any company)</TableHead>
              <TableHead className="hidden md:table-cell">Granted</TableHead>
              {(manage || revoke) && (
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {p.access.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No email address has portal access.
                </TableCell>
              </TableRow>
            )}
            {p.access.map((a) => {
              const ref = { clientId, accessId: a.id, expectedVersion: a.version };
              const who = a.email ?? a.contactName ?? "this address";
              return (
                <TableRow key={a.id}>
                  <TableCell>
                    <span className="break-all font-medium">{a.email ?? "Hidden"}</span>
                    <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {a.contactName ?? "Not a contact"}
                      {a.contactName && (
                        <Badge variant="outline">{a.contactPrimary ? "Primary contact" : "Additional contact"}</Badge>
                      )}
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge variant={a.status === "active" ? "secondary" : "outline"}>{STATUS_LABELS[a.status]}</Badge>
                  </TableCell>
                  <TableCell className="text-sm">
                    {EMAIL_LABELS[a.activationEmailStatus]}
                    {a.activationEmailSentAt && (
                      <span className="block text-xs text-muted-foreground">
                        Last sent {formatUtc(a.activationEmailSentAt)}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-sm">{a.lastLoginAt ? formatUtc(a.lastLoginAt) : "Never"}</TableCell>
                  <TableCell className="hidden text-sm md:table-cell">
                    {formatUtc(a.grantedAt)}
                    {a.grantedByName && (
                      <span className="block text-xs text-muted-foreground">by {a.grantedByName}</span>
                    )}
                  </TableCell>
                  {(manage || revoke) && (
                    <TableCell>
                      <div className="flex flex-wrap justify-end gap-1">
                        {manage && a.status === "active" && p.enabled && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            aria-label={`Resend activation email to ${who}`}
                            onClick={() =>
                              run(() => resendActivationEmailAction(ref), {
                                onSuccess: (d) =>
                                  d.emailSent ? toast.success("Activation email sent.") : warnIfNotSent(false),
                              })
                            }
                          >
                            Resend email
                          </Button>
                        )}
                        {revoke && a.status === "active" && p.enabled && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            aria-label={`Sign out ${who}`}
                            onClick={() =>
                              setConfirming({
                                title: "Sign out of the portal?",
                                description: `${who} is signed out on every device, also from other companies they can open, and an unused login link stops working. Their access stays, so they can request a new link.`,
                                action: "Sign out",
                                success: "Signed out of the client portal.",
                                run: () => revokePortalSessionsAction(ref),
                              })
                            }
                          >
                            Sign out
                          </Button>
                        )}
                        {manage && a.status === "active" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            aria-label={`Deactivate ${who}`}
                            onClick={() =>
                              setConfirming({
                                title: "Deactivate portal access?",
                                description: `${who} loses access to this client and is signed out of the portal, also from other companies they can open. They can sign in again for those.`,
                                action: "Deactivate",
                                success: "Portal access deactivated.",
                                run: () => deactivatePortalAccessAction(ref),
                              })
                            }
                          >
                            Deactivate
                          </Button>
                        )}
                        {manage && a.status === "inactive" && p.enabled && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            aria-label={`Reactivate ${who}`}
                            onClick={() =>
                              run(() => reactivatePortalAccessAction(ref), { success: "Portal access reactivated." })
                            }
                          >
                            Reactivate
                          </Button>
                        )}
                        {manage && a.status !== "removed" && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isPending}
                            aria-label={`Remove ${who}`}
                            onClick={() =>
                              setConfirming({
                                title: "Remove portal access?",
                                description: `${who} loses access to this client only, and is signed out of the portal, also from other companies they can open. They can sign in again for those. The history is kept, and the address can be added again.`,
                                action: "Remove access",
                                success: "Portal access removed.",
                                run: () => removePortalAccessAction(ref),
                              })
                            }
                          >
                            Remove
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <AlertDialog open={!!confirming} onOpenChange={(o) => !o && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirming?.title}</AlertDialogTitle>
            <AlertDialogDescription>{confirming?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const c = confirming;
                setConfirming(null);
                if (c) void run(c.run, { success: c.success });
              }}
            >
              {confirming?.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
