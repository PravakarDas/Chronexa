"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { setCountryActiveAction } from "@/server/modules/reference-data/actions";

export interface CountryRowData {
  code: string;
  name: string;
  isActive: boolean;
  version: number;
}

export function CountriesTable({
  rows,
  total,
  page,
  pageSize,
  canManage,
}: {
  rows: CountryRowData[];
  total: number;
  page: number;
  pageSize: number;
  canManage: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { run, isPending } = useServerAction();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const pages = Math.max(1, Math.ceil(total / pageSize));

  function go(next: { q?: string; status?: string; page?: number }) {
    const sp = new URLSearchParams(params.toString());
    sp.set("tab", "countries");
    for (const k of ["q", "status"] as const) {
      const v = next[k];
      if (v === undefined) continue;
      if (v && v !== "all") sp.set(k, v);
      else sp.delete(k);
      sp.delete("page");
    }
    if (next.page !== undefined) {
      if (next.page > 1) sp.set("page", String(next.page));
      else sp.delete("page");
    }
    router.push(`${pathname}?${sp.toString()}`);
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Standard ISO 3166-1 countries. Deactivating a country removes it from selection lists only; clients that already
        use it keep it. Countries are never deleted.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <form
          className="flex gap-2"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            go({ q: search.trim() });
          }}
        >
          <Input
            aria-label="Search countries"
            placeholder="Search name or code…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={100}
            className="sm:w-64"
          />
          <Button type="submit" variant="outline">
            Search
          </Button>
        </form>
        <Select value={params.get("status") ?? "all"} onValueChange={(v) => go({ status: v })}>
          <SelectTrigger aria-label="Filter by status" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="inactive">Inactive</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-20">Code</TableHead>
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              {canManage && (
                <TableHead className="w-32">
                  <span className="sr-only">Actions</span>
                </TableHead>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} className="h-24 text-center text-muted-foreground">
                  No countries found.
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.code}>
                <TableCell className="font-mono text-xs">{r.code}</TableCell>
                <TableCell>{r.name}</TableCell>
                <TableCell>
                  <Badge variant={r.isActive ? "secondary" : "outline"} className={r.isActive ? undefined : "text-muted-foreground"}>
                    {r.isActive ? "Active" : "Inactive"}
                  </Badge>
                </TableCell>
                {canManage && (
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isPending}
                      onClick={() =>
                        run(
                          () =>
                            setCountryActiveAction({ code: r.code, expectedVersion: r.version, active: !r.isActive }),
                          { success: r.isActive ? `${r.name} deactivated.` : `${r.name} activated.` },
                        )
                      }
                    >
                      {r.isActive ? "Deactivate" : "Activate"}
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>
          {total} countr{total === 1 ? "y" : "ies"}
          {pages > 1 && ` · page ${page} of ${pages}`}
        </span>
        {pages > 1 && (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => go({ page: page - 1 })}>
              Previous
            </Button>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => go({ page: page + 1 })}>
              Next
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
