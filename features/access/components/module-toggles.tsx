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
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { setModuleEnabledAction } from "@/server/modules/access/actions";
import type { ModuleRow } from "@/server/modules/access/module-service";
import { useServerAction } from "../lib/use-server-action";

export function ModuleToggles({ modules, canManage }: { modules: ModuleRow[]; canManage: boolean }) {
  const { run, isPending } = useServerAction();
  const [pending, setPending] = useState<{ module: ModuleRow; enabled: boolean } | null>(null);
  const labelOf = (key: string) => modules.find((m) => m.key === key)?.label ?? key;

  async function confirm() {
    if (!pending) return;
    const res = await run(
      () => setModuleEnabledAction({ moduleKey: pending.module.key, enabled: pending.enabled }),
      { success: pending.enabled ? "Module enabled." : "Module disabled." },
    );
    if (res.ok) setPending(null);
  }

  return (
    <>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Module</TableHead>
              <TableHead>Depends on</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-24 text-right">Enabled</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {modules.map((m) => (
              <TableRow key={m.key}>
                <TableCell>
                  <div className="flex items-center gap-2 font-medium">
                    {m.label}
                    {m.core && <Badge variant="outline">Core</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">{m.description}</p>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {m.dependsOn.length ? m.dependsOn.map(labelOf).join(", ") : "—"}
                </TableCell>
                <TableCell>
                  {m.effectiveEnabled ? (
                    <Badge variant="secondary">On</Badge>
                  ) : (
                    <Badge variant="outline">Off</Badge>
                  )}
                </TableCell>
                <TableCell className="text-right">
                  <Switch
                    aria-label={`${m.label} enabled`}
                    checked={m.core ? true : (m.setting ?? m.defaultEnabled)}
                    disabled={m.core || !canManage || isPending}
                    title={m.core ? "Core modules cannot be disabled." : undefined}
                    onCheckedChange={(enabled) => setPending({ module: m, enabled })}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <AlertDialog open={!!pending} onOpenChange={(o) => !o && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending?.enabled ? "Enable" : "Disable"} {pending?.module.label}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pending?.enabled
                ? "The module becomes available to everyone whose role grants its permissions."
                : "Nobody can use the module while it is disabled, including administrators. Its data and role permissions are kept."}
              {!pending?.enabled && pending?.module.dependents.length ? (
                <span className="mt-2 block font-medium text-destructive">
                  These modules depend on it and will also stop working:{" "}
                  {pending.module.dependents.map(labelOf).join(", ")}.
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={isPending}
              onClick={(e) => {
                e.preventDefault();
                void confirm();
              }}
            >
              {pending?.enabled ? "Enable" : "Disable"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
