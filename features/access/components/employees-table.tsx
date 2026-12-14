"use client";

import { IconLock } from "@tabler/icons-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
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
import { assignRoleAction } from "@/server/modules/access/actions";
import type { EmployeeRow } from "@/server/modules/access/assignment-service";
import { useServerAction } from "../lib/use-server-action";

export interface AssignableRole {
  id: string;
  name: string;
  description: string | null;
}

interface Props {
  rows: EmployeeRow[];
  total: number;
  page: number;
  pageSize: number;
  assignableRoles: AssignableRole[];
  /** User IDs whose role the actor may change. */
  changeable: string[];
  /** Show search and pagination (false inside the role Members tab). */
  navigable?: boolean;
  currentUserId: string;
}

export function EmployeesTable({
  rows,
  total,
  page,
  pageSize,
  assignableRoles,
  changeable,
  navigable = true,
  currentUserId,
}: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const [editing, setEditing] = useState<EmployeeRow | null>(null);
  const changeableSet = new Set(changeable);
  const pages = Math.max(1, Math.ceil(total / pageSize));

  function go(next: { q?: string; page?: number }) {
    const sp = new URLSearchParams(params.toString());
    if (next.q !== undefined) {
      if (next.q) sp.set("q", next.q);
      else sp.delete("q");
      sp.delete("page");
    }
    if (next.page !== undefined) {
      if (next.page > 1) sp.set("page", String(next.page));
      else sp.delete("page");
    }
    const qs = sp.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  return (
    <div className="space-y-4">
      {navigable && (
        <form
          className="flex gap-2"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            go({ q: search.trim() });
          }}
        >
          <Input
            aria-label="Search employees"
            placeholder="Search by name or email…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={100}
            className="sm:w-72"
          />
          <Button type="submit" variant="outline">
            Search
          </Button>
        </form>
      )}
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-32">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  No employees found.
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.userId}>
                <TableCell className="font-medium">
                  <span className="flex items-center gap-2">
                    {r.name}
                    {r.userId === currentUserId && <Badge variant="outline">You</Badge>}
                    {r.isProtected && (
                      <Badge title="Protected administrator account">
                        <IconLock className="size-3" aria-hidden />
                        Protected
                      </Badge>
                    )}
                  </span>
                </TableCell>
                <TableCell className="text-muted-foreground">{r.email}</TableCell>
                <TableCell>
                  <Link href={`/admin/roles/${r.roleId}`} className="hover:underline">
                    {r.roleName}
                  </Link>
                </TableCell>
                <TableCell>
                  <Badge variant={r.status === "active" ? "secondary" : "outline"} className="capitalize">
                    {r.status}
                  </Badge>
                </TableCell>
                <TableCell className="text-right">
                  {changeableSet.has(r.userId) && (
                    <Button size="sm" variant="outline" onClick={() => setEditing(r)}>
                      Change role
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {navigable && pages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            Page {page} of {pages} · {total} employees
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => go({ page: page - 1 })}>
              Previous
            </Button>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => go({ page: page + 1 })}>
              Next
            </Button>
          </div>
        </div>
      )}
      <ChangeRoleDialog employee={editing} roles={assignableRoles} onClose={() => setEditing(null)} />
    </div>
  );
}

function ChangeRoleDialog({
  employee,
  roles,
  onClose,
}: {
  employee: EmployeeRow | null;
  roles: AssignableRole[];
  onClose: () => void;
}) {
  const { run, isPending, error, clearError } = useServerAction();
  const [roleId, setRoleId] = useState<string>("");
  const options = roles.filter((r) => r.id !== employee?.roleId);
  const selected = roles.find((r) => r.id === roleId);

  function close() {
    setRoleId("");
    clearError();
    onClose();
  }

  return (
    <Dialog open={!!employee} onOpenChange={(o) => !o && close()}>
      <DialogContent>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!employee || !roleId) return;
            const res = await run(
              () =>
                assignRoleAction({
                  employeeUserId: employee.userId,
                  roleId,
                  expectedCurrentRoleId: employee.roleId,
                }),
              { success: "Role changed." },
            );
            if (res.ok) close();
          }}
        >
          <DialogHeader>
            <DialogTitle>Change role</DialogTitle>
            <DialogDescription>
              {employee?.name} currently has the role &quot;{employee?.roleName}&quot;. The new role applies on
              their next request.
            </DialogDescription>
          </DialogHeader>
          <div className="my-4 space-y-2">
            <Label htmlFor="new-role">New role</Label>
            {options.length === 0 ? (
              <p className="text-sm text-muted-foreground">There are no other roles you can assign.</p>
            ) : (
              <Select value={roleId} onValueChange={setRoleId}>
                <SelectTrigger id="new-role" className="w-full">
                  <SelectValue placeholder="Select a role" />
                </SelectTrigger>
                <SelectContent>
                  {options.map((r) => (
                    <SelectItem key={r.id} value={r.id}>
                      {r.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {selected?.description && <p className="text-xs text-muted-foreground">{selected.description}</p>}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={isPending}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending || !roleId}>
              {isPending ? "Saving…" : "Change role"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
