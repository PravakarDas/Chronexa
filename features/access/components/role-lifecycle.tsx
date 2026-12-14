"use client";

import { useRouter } from "next/navigation";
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
  archiveRoleAction,
  duplicateRoleAction,
  restoreRoleAction,
  setRoleActiveAction,
} from "@/server/modules/access/actions";
import { useServerAction } from "../lib/use-server-action";

export interface LifecycleRole {
  id: string;
  name: string;
  isActive: boolean;
  archivedAt: Date | string | null;
  version: number;
  /** Null when the viewer may not see member counts; the server still checks. */
  memberCount: number | null;
}

type Pending = "deactivate" | "activate" | "archive" | "restore" | null;

/** Duplicate / activate / deactivate / archive / restore with confirmation. */
export function useRoleLifecycle() {
  const [pending, setPending] = useState<{ kind: Pending; role: LifecycleRole | null }>({ kind: null, role: null });
  const [duplicating, setDuplicating] = useState<LifecycleRole | null>(null);
  return {
    open: (kind: Exclude<Pending, null>, role: LifecycleRole) => setPending({ kind, role }),
    duplicate: (role: LifecycleRole) => setDuplicating(role),
    dialogs: (
      <>
        <ConfirmLifecycle
          kind={pending.kind}
          role={pending.role}
          onClose={() => setPending({ kind: null, role: null })}
        />
        <DuplicateRoleDialog role={duplicating} onClose={() => setDuplicating(null)} />
      </>
    ),
  };
}

const COPY: Record<Exclude<Pending, null>, { title: string; body: (r: LifecycleRole) => string; cta: string; success: string }> = {
  deactivate: {
    title: "Deactivate role",
    body: (r) => `"${r.name}" will no longer be assignable. It must have no employees.`,
    cta: "Deactivate",
    success: "Role deactivated.",
  },
  activate: {
    title: "Activate role",
    body: (r) => `"${r.name}" will become assignable again.`,
    cta: "Activate",
    success: "Role activated.",
  },
  archive: {
    title: "Archive role",
    body: (r) =>
      `"${r.name}" will be archived. Archived roles cannot be assigned or edited. The role and its history are kept, and it can be restored later.`,
    cta: "Archive",
    success: "Role archived.",
  },
  restore: {
    title: "Restore role",
    body: (r) => `"${r.name}" will be restored as an inactive role. Activate it to make it assignable.`,
    cta: "Restore",
    success: "Role restored.",
  },
};

function ConfirmLifecycle({ kind, role, onClose }: { kind: Pending; role: LifecycleRole | null; onClose: () => void }) {
  const { run, isPending } = useServerAction();
  const copy = kind ? COPY[kind] : null;
  const blocked = (kind === "deactivate" || kind === "archive") && (role?.memberCount ?? 0) > 0;

  async function confirm() {
    if (!kind || !role) return;
    const input = { roleId: role.id, expectedVersion: role.version };
    const res = await run(
      () =>
        kind === "archive"
          ? archiveRoleAction(input)
          : kind === "restore"
            ? restoreRoleAction(input)
            : setRoleActiveAction({ ...input, active: kind === "activate" }),
      { success: copy?.success },
    );
    if (res.ok) onClose();
  }

  return (
    <AlertDialog open={!!kind && !!role} onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy?.title}</AlertDialogTitle>
          <AlertDialogDescription>
            {role && copy?.body(role)}
            {blocked && (
              <span className="mt-2 block font-medium text-destructive">
                {role!.memberCount} employee{role!.memberCount === 1 ? " has" : "s have"} this role. Reassign
                them first.
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={isPending || blocked}
            onClick={(e) => {
              e.preventDefault();
              void confirm();
            }}
          >
            {isPending ? "Working…" : copy?.cta}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DuplicateRoleDialog({ role, onClose }: { role: LifecycleRole | null; onClose: () => void }) {
  const router = useRouter();
  const { run, isPending, error, clearError } = useServerAction();
  const [name, setName] = useState("");

  return (
    <Dialog
      open={!!role}
      onOpenChange={(o) => {
        if (!o) {
          onClose();
          setName("");
          clearError();
        }
      }}
    >
      <DialogContent>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!role) return;
            const res = await run(() => duplicateRoleAction({ sourceRoleId: role.id, name }), {
              success: "Role duplicated.",
              refresh: false,
            });
            if (res.ok) {
              onClose();
              setName("");
              router.push(`/admin/roles/${res.data.id}`);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>Duplicate role</DialogTitle>
            <DialogDescription>
              Creates a new role with the same permissions as &quot;{role?.name}&quot;.
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-2">
            <Label htmlFor="duplicate-name">New role name</Label>
            <Input
              id="duplicate-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={100}
              required
              autoFocus
            />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending || name.trim().length < 2}>
              {isPending ? "Duplicating…" : "Duplicate"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
