"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useServerAction } from "@/features/access/lib/use-server-action";
import {
  addContactAction,
  deactivateContactAction,
  reactivateContactAction,
  setPrimaryContactAction,
  updateContactAction,
} from "@/server/modules/clients/actions";

/** A contact as sent by the server; email and phone are absent when hidden. */
export interface ContactData {
  id: string;
  name: string;
  email?: string | null;
  phone?: string | null;
  jobTitle: string | null;
  isPrimary: boolean;
  status: "active" | "inactive";
  version: number;
}

type Editing = { mode: "add" } | { mode: "edit"; contact: ContactData } | null;

export function ClientContacts({
  clientId,
  contacts,
  canManage,
  contactRead,
  contactEdit,
  archived,
}: {
  clientId: string;
  contacts: ContactData[];
  canManage: boolean;
  contactRead: boolean;
  contactEdit: boolean;
  archived: boolean;
}) {
  const { run, isPending } = useServerAction();
  const [editing, setEditing] = useState<Editing>(null);
  const [deactivating, setDeactivating] = useState<ContactData | null>(null);
  // Contacts need an email or phone, so adding one needs contact-detail edit access.
  const canAdd = canManage && contactEdit && !archived;
  const active = contacts.filter((c) => c.status === "active");

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground">
          {archived
            ? "This client is archived; contacts are read-only."
            : "Contacts are not login accounts. Having an email here gives no portal access."}
        </p>
        {canAdd && <Button onClick={() => setEditing({ mode: "add" })}>Add contact</Button>}
      </div>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead className="hidden md:table-cell">Job title</TableHead>
              {contactRead && <TableHead>Email</TableHead>}
              {contactRead && <TableHead className="hidden md:table-cell">Phone</TableHead>}
              <TableHead>Status</TableHead>
              {canManage && !archived && (
                <TableHead className="w-64">
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {contacts.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  No contacts yet.
                </TableCell>
              </TableRow>
            )}
            {contacts.map((c) => (
              <TableRow key={c.id}>
                <TableCell className="font-medium">
                  <span className="flex flex-wrap items-center gap-2">
                    {c.name}
                    {c.isPrimary && <Badge>Primary</Badge>}
                  </span>
                </TableCell>
                <TableCell className="hidden text-muted-foreground md:table-cell">{c.jobTitle ?? "—"}</TableCell>
                {contactRead && <TableCell className="break-all">{c.email ?? "—"}</TableCell>}
                {contactRead && <TableCell className="hidden md:table-cell">{c.phone ?? "—"}</TableCell>}
                <TableCell>
                  <Badge
                    variant={c.status === "active" ? "secondary" : "outline"}
                    className={c.status === "inactive" ? "text-muted-foreground" : undefined}
                  >
                    {c.status === "active" ? "Active" : "Inactive"}
                  </Badge>
                </TableCell>
                {canManage && !archived && (
                  <TableCell className="text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      <Button size="sm" variant="ghost" onClick={() => setEditing({ mode: "edit", contact: c })}>
                        Edit
                      </Button>
                      {c.status === "active" && !c.isPrimary && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isPending}
                          onClick={() =>
                            run(() => setPrimaryContactAction({ contactId: c.id, expectedVersion: c.version }), {
                              success: `${c.name} is now the primary contact.`,
                            })
                          }
                        >
                          Make primary
                        </Button>
                      )}
                      {c.status === "active" ? (
                        <Button size="sm" variant="ghost" onClick={() => setDeactivating(c)}>
                          Deactivate
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isPending}
                          onClick={() =>
                            run(() => reactivateContactAction({ contactId: c.id, expectedVersion: c.version }), {
                              success: "Contact reactivated.",
                            })
                          }
                        >
                          Reactivate
                        </Button>
                      )}
                    </div>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ContactDialog
        key={editing ? (editing.mode === "edit" ? editing.contact.id : "add") : "closed"}
        clientId={clientId}
        editing={editing}
        contactEdit={contactEdit}
        contactRead={contactRead}
        onClose={() => setEditing(null)}
      />
      <DeactivateDialog
        key={deactivating?.id ?? "none"}
        contact={deactivating}
        others={active.filter((c) => c.id !== deactivating?.id)}
        onClose={() => setDeactivating(null)}
      />
    </div>
  );
}

function ContactDialog({
  clientId,
  editing,
  contactEdit,
  contactRead,
  onClose,
}: {
  clientId: string;
  editing: Editing;
  contactEdit: boolean;
  /** Without it, an existing contact's name cannot change (see updateContact). */
  contactRead: boolean;
  onClose: () => void;
}) {
  const { run, isPending, error, clearError } = useServerAction();
  const initial = editing?.mode === "edit" ? editing.contact : null;
  const [v, setV] = useState({
    name: initial?.name ?? "",
    jobTitle: initial?.jobTitle ?? "",
    email: initial?.email ?? "",
    phone: initial?.phone ?? "",
  });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement>) => {
    clearError();
    setV((s) => ({ ...s, [k]: e.target.value }));
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!editing) return;
    // Email and phone are sent only with edit access; the server rejects them otherwise.
    const details = contactEdit ? { email: v.email, phone: v.phone } : {};
    const res =
      editing.mode === "add"
        ? await run(() => addContactAction({ clientId, name: v.name, jobTitle: v.jobTitle, ...details }), {
            success: "Contact added.",
          })
        : await run(
            () =>
              updateContactAction({
                contactId: editing.contact.id,
                expectedVersion: editing.contact.version,
                name: v.name,
                jobTitle: v.jobTitle,
                ...details,
              }),
            { success: "Contact updated." },
          );
    if (res.ok) onClose();
  }

  const nameLocked = editing?.mode === "edit" && !contactRead;
  const input = (k: keyof typeof v, label: string, type = "text", max = 100) => (
    <div className="space-y-1.5">
      <Label htmlFor={`contact-${k}`}>{label}</Label>
      <Input
        id={`contact-${k}`}
        type={type}
        value={v[k]}
        onChange={set(k)}
        maxLength={max}
        autoComplete="off"
        readOnly={k === "name" && nameLocked}
      />
    </div>
  );

  return (
    <Dialog open={!!editing} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={submit} noValidate>
          <DialogHeader>
            <DialogTitle>{editing?.mode === "edit" ? "Edit contact" : "Add contact"}</DialogTitle>
            <DialogDescription>
              {contactEdit
                ? "An email address or a phone number is required. Email addresses are stored in lower case."
                : nameLocked
                  ? "You can change the job title. The name, email and phone need access to contact details."
                  : "You can change the name and job title. Email and phone are hidden for your role."}
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 grid gap-4 sm:grid-cols-2">
            {input("name", "Name")}
            {input("jobTitle", "Job title")}
            {contactEdit && input("email", "Email", "email", 254)}
            {contactEdit && input("phone", "Phone", "tel", 40)}
          </div>
          {error && (
            <p role="alert" className="mb-4 text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeactivateDialog({
  contact,
  others,
  onClose,
}: {
  contact: ContactData | null;
  others: ContactData[];
  onClose: () => void;
}) {
  const { run, isPending, error } = useServerAction();
  const [successor, setSuccessor] = useState("");
  const needsSuccessor = !!contact?.isPrimary && others.length > 0;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!contact) return;
    const res = await run(
      () =>
        deactivateContactAction({
          contactId: contact.id,
          expectedVersion: contact.version,
          ...(needsSuccessor ? { successorContactId: successor } : {}),
        }),
      { success: "Contact deactivated." },
    );
    if (res.ok) onClose();
  }

  return (
    <Dialog open={!!contact} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>Deactivate contact</DialogTitle>
            <DialogDescription>
              {contact?.name} stays in the client&apos;s history and can be reactivated later. Nothing is deleted.
            </DialogDescription>
          </DialogHeader>
          {needsSuccessor && (
            <div className="my-4 space-y-2">
              <Label htmlFor="successor">New primary contact</Label>
              <Select value={successor} onValueChange={setSuccessor}>
                <SelectTrigger id="successor" className="w-full">
                  <SelectValue placeholder="Select an active contact" />
                </SelectTrigger>
                <SelectContent>
                  {others.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                This is the primary contact. Choose who becomes primary instead.
              </p>
            </div>
          )}
          {contact?.isPrimary && others.length === 0 && (
            <p className="my-4 text-sm text-muted-foreground">
              This is the last active contact. The client will have no primary contact.
            </p>
          )}
          {error && (
            <p role="alert" className="mb-4 text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending || (needsSuccessor && !successor)}>
              {isPending ? "Saving…" : "Deactivate"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
