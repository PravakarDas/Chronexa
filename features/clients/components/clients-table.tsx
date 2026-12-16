"use client";

import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";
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
import { CLIENT_TYPE_LABELS, ClientStatusBadge } from "./client-status-badge";
import { type ComboOption, OptionCombobox } from "./option-combobox";

/** A directory row as sent by the server (dates serialised, protected values absent when hidden). */
export interface ClientRowData {
  id: string;
  code: string;
  name: string;
  type: "individual" | "company";
  countryName: string | null;
  marketplaceLabel: string | null;
  status: "active" | "inactive";
  archived: boolean;
  ownerName: string | null;
  primaryContactName: string | null;
  primaryContactEmail?: string | null;
}

const ALL = "__all";

const STATUS_OPTIONS = [
  { value: "current", label: "Current (not archived)" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
  { value: "archived", label: "Archived" },
  { value: "all", label: "All, including archived" },
];

const SORTABLE: { key: string; label: string }[] = [
  { key: "code", label: "Code" },
  { key: "name", label: "Name" },
  { key: "country", label: "Country" },
];

export function ClientsTable({
  rows,
  total,
  page,
  pageSize,
  countries,
  marketplaces,
  showContactEmail,
}: {
  rows: ClientRowData[];
  total: number;
  page: number;
  pageSize: number;
  countries: ComboOption[];
  marketplaces: ComboOption[];
  /** The viewer can read contact details (clients.fields.contact_details.read). */
  showContactEmail: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const sort = params.get("sort") ?? "name";
  const dir = params.get("dir") === "desc" ? "desc" : "asc";

  function go(next: Record<string, string | number | undefined>) {
    const sp = new URLSearchParams(params.toString());
    let resetPage = false;
    for (const [k, v] of Object.entries(next)) {
      if (k === "page") continue;
      if (v === undefined) continue;
      resetPage = true;
      if (v !== "" && v !== ALL) sp.set(k, String(v));
      else sp.delete(k);
    }
    if (resetPage) sp.delete("page");
    if (next.page !== undefined) {
      if (Number(next.page) > 1) sp.set("page", String(next.page));
      else sp.delete("page");
    }
    const qs = sp.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  function sortBy(key: string) {
    go({ sort: key, dir: sort === key && dir === "asc" ? "desc" : "asc" });
  }

  const sortHeader = (key: string, label: string) => {
    const activeSort = sort === key;
    return (
      <button
        type="button"
        onClick={() => sortBy(key)}
        className="inline-flex items-center gap-1 font-medium hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Sort by ${label}${activeSort ? (dir === "asc" ? ", currently ascending" : ", currently descending") : ""}`}
      >
        {label}
        {activeSort &&
          (dir === "asc" ? <IconArrowUp className="size-3" aria-hidden /> : <IconArrowDown className="size-3" aria-hidden />)}
      </button>
    );
  };

  const hasFilters = ["q", "status", "country", "marketplace", "type"].some((k) => params.has(k));

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 xl:flex-row xl:items-center">
        <form
          className="flex gap-2"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            go({ q: search.trim() });
          }}
        >
          <Input
            aria-label="Search clients"
            placeholder={showContactEmail ? "Search name, code, contact, email…" : "Search name, code, contact…"}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            maxLength={100}
            className="sm:w-72"
          />
          <Button type="submit" variant="outline">
            Search
          </Button>
        </form>
        <div className="flex flex-wrap gap-2">
          <Select value={params.get("status") ?? "current"} onValueChange={(v) => go({ status: v === "current" ? "" : v })}>
            <SelectTrigger aria-label="Filter by status" className="w-52">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STATUS_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={params.get("type") ?? ALL} onValueChange={(v) => go({ type: v })}>
            <SelectTrigger aria-label="Filter by client type" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All types</SelectItem>
              <SelectItem value="company">Company</SelectItem>
              <SelectItem value="individual">Individual</SelectItem>
            </SelectContent>
          </Select>
          <OptionCombobox
            ariaLabel="Filter by country"
            value={params.get("country") ?? ""}
            onChange={(v) => go({ country: v })}
            options={countries}
            placeholder="All countries"
            clearLabel="All countries"
            searchPlaceholder="Search countries…"
            className="w-52"
          />
          {marketplaces.length > 0 && (
            <Select value={params.get("marketplace") ?? ALL} onValueChange={(v) => go({ marketplace: v })}>
              <SelectTrigger aria-label="Filter by marketplace" className="w-48">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All marketplaces</SelectItem>
                {marketplaces.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                    {!m.active && " (inactive)"}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {hasFilters && (
            <Button variant="ghost" onClick={() => router.push(pathname)}>
              Clear
            </Button>
          )}
        </div>
      </div>

      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              {SORTABLE.slice(0, 2).map((s) => (
                <TableHead key={s.key} aria-sort={sort === s.key ? (dir === "asc" ? "ascending" : "descending") : undefined}>
                  {sortHeader(s.key, s.label)}
                </TableHead>
              ))}
              <TableHead className="hidden md:table-cell">Type</TableHead>
              <TableHead
                className="hidden lg:table-cell"
                aria-sort={sort === "country" ? (dir === "asc" ? "ascending" : "descending") : undefined}
              >
                {sortHeader("country", "Country")}
              </TableHead>
              <TableHead className="hidden lg:table-cell">Marketplace</TableHead>
              <TableHead>Primary contact</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-20">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="h-24 text-center text-muted-foreground">
                  {hasFilters ? "No clients match these filters." : "No clients yet."}
                </TableCell>
              </TableRow>
            )}
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="whitespace-nowrap font-mono text-xs">{r.code}</TableCell>
                <TableCell className="font-medium">
                  <Link href={`/clients/${r.id}`} className="hover:underline">
                    {r.name}
                  </Link>
                </TableCell>
                <TableCell className="hidden text-muted-foreground md:table-cell">{CLIENT_TYPE_LABELS[r.type]}</TableCell>
                <TableCell className="hidden text-muted-foreground lg:table-cell">{r.countryName ?? "—"}</TableCell>
                <TableCell className="hidden text-muted-foreground lg:table-cell">{r.marketplaceLabel ?? "—"}</TableCell>
                <TableCell>
                  {r.primaryContactName ? (
                    <span className="flex flex-col">
                      <span>{r.primaryContactName}</span>
                      {showContactEmail && r.primaryContactEmail && (
                        <span className="text-xs text-muted-foreground">{r.primaryContactEmail}</span>
                      )}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <ClientStatusBadge status={r.status} archived={r.archived} />
                </TableCell>
                <TableCell className="text-right">
                  <Button asChild size="sm" variant="outline">
                    <Link href={`/clients/${r.id}`} aria-label={`View ${r.name}`}>
                      View
                    </Link>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>
          {total} client{total === 1 ? "" : "s"}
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
