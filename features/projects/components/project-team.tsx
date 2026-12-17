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
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { type ComboOption, OptionCombobox } from "@/features/clients/components/option-combobox";
import { addAssignmentAction, removeAssignmentAction } from "@/server/modules/projects/actions";
import type { AssignmentData } from "./project-detail";

/**
 * Current team and assignment history. Removing someone keeps the history
 * row. Only names are shown; no contact or employment details.
 */
export function ProjectTeam({
  projectId,
  ownerUserId,
  ownerName,
  assignments,
  canManage,
  employees,
}: {
  projectId: string;
  ownerUserId: string;
  ownerName: string;
  assignments: AssignmentData[];
  canManage: boolean;
  /** Assignable employees (id and name), when the viewer may manage the team. */
  employees: ComboOption[] | null;
}) {
  const { run, isPending } = useServerAction();
  const [choice, setChoice] = useState("");
  const [removing, setRemoving] = useState<AssignmentData | null>(null);
  const current = assignments.filter((a) => !a.removedAt);
  const history = assignments.filter((a) => a.removedAt);
  const available = (employees ?? []).filter((e) => !current.some((a) => a.userId === e.value));

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Team</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Owner: <span className="text-foreground">{ownerName}</span>. Assigned employees can see this project when their
            role grants project access at the Assigned scope.
          </p>
          {canManage && employees && (
            <form
              className="flex flex-col gap-2 sm:flex-row"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!choice) return;
                const res = await run(() => addAssignmentAction({ projectId, userId: choice }), {
                  success: "Employee assigned.",
                });
                if (res.ok) setChoice("");
              }}
            >
              <div className="sm:w-72">
                <OptionCombobox
                  ariaLabel="Employee to assign"
                  value={choice}
                  onChange={setChoice}
                  options={available}
                  placeholder="Choose an employee"
                  searchPlaceholder="Search employees…"
                  emptyText="No other active employees."
                  allowClear={false}
                  disabled={isPending}
                />
              </div>
              <Button type="submit" disabled={isPending || !choice}>
                Assign
              </Button>
            </form>
          )}
          <div className="rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead className="hidden md:table-cell">Assigned</TableHead>
                  <TableHead className="hidden md:table-cell">By</TableHead>
                  {canManage && (
                    <TableHead className="w-24">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <TableBody>
                {current.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={canManage ? 4 : 3} className="h-16 text-center text-muted-foreground">
                      No one is assigned.
                    </TableCell>
                  </TableRow>
                )}
                {current.map((a) => (
                  <TableRow key={a.id}>
                    <TableCell>
                      {a.name}
                      {!a.employeeActive && <span className="ml-1 text-xs text-muted-foreground">(inactive)</span>}
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground md:table-cell">{formatUtc(a.assignedAt)}</TableCell>
                    <TableCell className="hidden text-muted-foreground md:table-cell">{a.assignedByName ?? "—"}</TableCell>
                    {canManage && (
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" disabled={isPending} onClick={() => setRemoving(a)}>
                          Remove
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {history.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Earlier assignments</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-1 text-sm">
              {history.map((a) => (
                <li key={a.id} className="text-muted-foreground">
                  <span className="text-foreground">{a.name}</span> · {formatUtc(a.assignedAt)} → {a.removedAt && formatUtc(a.removedAt)}
                  {a.removedByName && ` (removed by ${a.removedByName})`}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.name} from the team?</AlertDialogTitle>
            <AlertDialogDescription>
              They lose access that came only from this assignment (including to the client through this project). The
              assignment stays in the history.{" "}
              {removing?.userId === ownerUserId
                ? "They own this project, so they keep its tasks and task assignments."
                : `Their task assignments in this project end, and the open tasks they own pass to the project owner (${ownerName}).`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                const a = removing;
                setRemoving(null);
                if (a) await run(() => removeAssignmentAction({ projectId, assignmentId: a.id }), { success: "Assignment removed." });
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
