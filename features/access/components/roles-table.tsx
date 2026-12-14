"use client";

import { IconDots } from "@tabler/icons-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { RoleCapabilities, RoleSummary } from "@/server/modules/access/role-service";
import { formatUtc } from "../lib/labels";
import { RoleStatusBadge, RoleTypeBadge } from "./role-badges";
import { useRoleLifecycle } from "./role-lifecycle";

type Filter = "all" | "active" | "inactive" | "archived";

export function RolesTable({
  roles,
  capabilities,
  canCreate,
  showMemberCounts,
}: {
  roles: RoleSummary[];
  capabilities: Record<string, RoleCapabilities>;
  canCreate: boolean;
  /** Only for viewers with employees.view at the All scope. */
  showMemberCounts: boolean;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const lifecycle = useRoleLifecycle();

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return roles.filter((r) => {
      if (filter === "active" && !r.isActive) return false;
      if (filter === "inactive" && (r.isActive || r.archivedAt)) return false;
      if (filter === "archived" && !r.archivedAt) return false;
      if (filter === "all" && r.archivedAt) return false;
      return !q || r.name.toLowerCase().includes(q) || (r.description ?? "").toLowerCase().includes(q);
    });
  }, [roles, filter, search]);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
          <TabsList>
            <TabsTrigger value="all">Current</TabsTrigger>
            <TabsTrigger value="active">Active</TabsTrigger>
            <TabsTrigger value="inactive">Inactive</TabsTrigger>
            <TabsTrigger value="archived">Archived</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex gap-2">
          <Input
            aria-label="Search roles"
            placeholder="Search roles…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="sm:w-64"
          />
          {canCreate && (
            <Button asChild>
              <Link href="/admin/roles/new">New role</Link>
            </Button>
          )}
        </div>
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Role</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Status</TableHead>
              {showMemberCounts && (
                <TableHead className="text-right" data-testid="role-member-count-header">
                  Employees
                </TableHead>
              )}
              <TableHead className="text-right">Permissions</TableHead>
              <TableHead>Updated</TableHead>
              <TableHead className="w-12">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.length === 0 && (
              <TableRow>
                <TableCell colSpan={showMemberCounts ? 7 : 6} className="h-24 text-center text-muted-foreground">
                  No roles match.
                </TableCell>
              </TableRow>
            )}
            {visible.map((r) => {
              const cap = capabilities[r.id];
              return (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link href={`/admin/roles/${r.id}`} className="font-medium hover:underline">
                      {r.name}
                    </Link>
                    {r.description && <p className="max-w-md truncate text-xs text-muted-foreground">{r.description}</p>}
                  </TableCell>
                  <TableCell>
                    <RoleTypeBadge isProtected={r.isProtected} isSystem={r.isSystem} />
                  </TableCell>
                  <TableCell>
                    <RoleStatusBadge isActive={r.isActive} archivedAt={r.archivedAt} />
                  </TableCell>
                  {showMemberCounts && <TableCell className="text-right tabular-nums">{r.memberCount}</TableCell>}
                  <TableCell className="text-right tabular-nums">{r.isProtected ? "All" : r.grantCount}</TableCell>
                  <TableCell className="whitespace-nowrap text-sm text-muted-foreground">{formatUtc(r.updatedAt)}</TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={`Actions for ${r.name}`}>
                          <IconDots className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem asChild>
                          <Link href={`/admin/roles/${r.id}`}>{cap?.edit ? "Edit" : "View"}</Link>
                        </DropdownMenuItem>
                        {cap?.duplicate && (
                          <DropdownMenuItem onSelect={() => lifecycle.duplicate(r)}>Duplicate</DropdownMenuItem>
                        )}
                        {(cap?.toggleActive || cap?.archive || cap?.restore) && <DropdownMenuSeparator />}
                        {cap?.toggleActive && (
                          <DropdownMenuItem onSelect={() => lifecycle.open(r.isActive ? "deactivate" : "activate", r)}>
                            {r.isActive ? "Deactivate" : "Activate"}
                          </DropdownMenuItem>
                        )}
                        {cap?.archive && (
                          <DropdownMenuItem onSelect={() => lifecycle.open("archive", r)}>Archive</DropdownMenuItem>
                        )}
                        {cap?.restore && (
                          <DropdownMenuItem onSelect={() => lifecycle.open("restore", r)}>Restore</DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      {lifecycle.dialogs}
    </div>
  );
}
