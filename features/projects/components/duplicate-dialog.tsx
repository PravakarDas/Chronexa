"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import { duplicateProjectAction } from "@/server/modules/projects/actions";
import {
  CLIENT_SPECIFIC_COPY_OPTIONS,
  type DuplicateCopyOption,
} from "@/server/modules/projects/constants";

const COPY_LABELS: Record<DuplicateCopyOption, { label: string; help: string }> = {
  description: { label: "Description", help: "The project description." },
  clientNotes: { label: "Client-visible notes", help: "Notes that may be shared with the client." },
  internalNotes: { label: "Internal notes", help: "Staff-only notes." },
  links: { label: "Links", help: "Current links, with their visibility." },
  pricing: { label: "Pricing", help: "Pricing model, currency and amounts." },
  assignments: { label: "Team", help: "Current assignees who are still active." },
  zohoApplications: { label: "Zoho applications", help: "Active applications only." },
};

export interface DuplicateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: { id: string; name: string; clientId: string | null };
  /** Active clients the viewer can create projects for. */
  clients: { id: string; code: string; name: string }[];
  /** Copy options the viewer may use (source read + destination write). */
  copyable: DuplicateCopyOption[];
}

type Duplicate = { id: string; code: string; name: string; archived: boolean };

/**
 * Duplicate a project. Nothing is copied unless selected; options the
 * viewer may not read or write are not offered (the server checks again).
 * Copying client-specific content to a different client needs an explicit
 * confirmation.
 */
export function DuplicateProjectDialog({ open, onOpenChange, source, clients, copyable }: DuplicateDialogProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const sameClientAvailable = !!source.clientId && clients.some((c) => c.id === source.clientId);
  const [clientId, setClientId] = useState(sameClientAvailable ? (source.clientId as string) : "");
  const [name, setName] = useState(`${source.name} (copy)`.slice(0, 200));
  const [copy, setCopy] = useState<DuplicateCopyOption[]>([]);
  const [confirmCross, setConfirmCross] = useState(false);
  const [duplicates, setDuplicates] = useState<Duplicate[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const crossClient = !!clientId && clientId !== source.clientId;
  const clientSpecific = copy.filter((c) => CLIENT_SPECIFIC_COPY_OPTIONS.includes(c));
  const needsConfirm = crossClient && clientSpecific.length > 0;

  function toggle(o: DuplicateCopyOption, on: boolean) {
    setCopy((c) => (on ? [...c, o] : c.filter((x) => x !== o)));
    setConfirmCross(false);
  }

  function submit(confirmDuplicate: boolean) {
    setError(null);
    startTransition(async () => {
      const res = await duplicateProjectAction({
        sourceProjectId: source.id,
        clientId,
        name,
        copy,
        confirmCrossClientCopy: needsConfirm && confirmCross,
        confirmDuplicate,
      });
      if (!res.ok) {
        if (res.details?.reason === "possible_duplicate") {
          setDuplicates((res.details.duplicates as Duplicate[]) ?? []);
          return;
        }
        setError(res.message);
        return;
      }
      const skipped = res.data.skippedAssignments;
      toast.success(
        `Project ${res.data.code} created.${skipped ? ` ${skipped} assignee${skipped === 1 ? " was" : "s were"} not copied (no longer active).` : ""}`,
      );
      onOpenChange(false);
      router.push(`/projects/${res.data.projectId}`);
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>Duplicate project</DialogTitle>
            <DialogDescription>
              Creates a new project with a new code, the default status and you as owner. Nothing else is copied unless you
              select it below.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="duplicate-client">Client</Label>
            {clients.length === 0 ? (
              <p className="text-sm text-muted-foreground">There is no active client you can create projects for.</p>
            ) : (
              <OptionCombobox
                id="duplicate-client"
                value={clientId}
                onChange={(v) => {
                  setClientId(v);
                  setConfirmCross(false);
                  setDuplicates(null);
                }}
                options={clients.map((c) => ({ value: c.id, label: `${c.name} (${c.code})`, active: true }))}
                placeholder="Choose a client"
                searchPlaceholder="Search clients…"
                allowClear={false}
                disabled={pending}
              />
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="duplicate-name">New project name</Label>
            <Input
              id="duplicate-name"
              value={name}
              maxLength={200}
              required
              onChange={(e) => {
                setName(e.target.value);
                setDuplicates(null);
              }}
              disabled={pending}
            />
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Copy</legend>
            {copyable.length === 0 && <p className="text-sm text-muted-foreground">Nothing else can be copied.</p>}
            {copyable.map((o) => (
              <div key={o} className="flex items-start gap-2">
                <Checkbox
                  id={`copy-${o}`}
                  checked={copy.includes(o)}
                  onCheckedChange={(v) => toggle(o, v === true)}
                  disabled={pending}
                />
                <div className="grid gap-0.5 leading-none">
                  <Label htmlFor={`copy-${o}`}>{COPY_LABELS[o].label}</Label>
                  <span className="text-xs text-muted-foreground">{COPY_LABELS[o].help}</span>
                </div>
              </div>
            ))}
          </fieldset>

          {needsConfirm && (
            <Alert>
              <AlertTitle>Different client</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>
                  The new project is for a different client. The selected{" "}
                  {clientSpecific.map((c) => COPY_LABELS[c].label.toLowerCase()).join(", ")} may contain information about the
                  original client.
                </p>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="confirm-cross-client"
                    checked={confirmCross}
                    onCheckedChange={(v) => setConfirmCross(v === true)}
                  />
                  <Label htmlFor="confirm-cross-client" className="leading-snug">
                    I have checked that this content may be copied to the new client.
                  </Label>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {duplicates && (
            <Alert>
              <AlertTitle>Possible duplicate</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>This client already has a project with this name:</p>
                <ul className="list-disc pl-5">
                  {duplicates.map((d) => (
                    <li key={d.id}>
                      <Link href={`/projects/${d.id}`} className="underline underline-offset-4" target="_blank">
                        {d.code} — {d.name}
                      </Link>
                      {d.archived && " (archived)"}
                    </li>
                  ))}
                </ul>
                <Button type="button" size="sm" disabled={pending} onClick={() => submit(true)}>
                  Create anyway
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !clientId || !name.trim() || (needsConfirm && !confirmCross)}>
              {pending ? "Creating…" : "Create copy"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
