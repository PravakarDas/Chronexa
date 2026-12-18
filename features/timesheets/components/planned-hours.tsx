"use client";

import { IconPencil } from "@tabler/icons-react";
import { useState } from "react";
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
import { Switch } from "@/components/ui/switch";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { setBillingDefaultAction, setPlannedHoursAction } from "@/server/modules/timesheets/actions";
import { MAX_PLANNED_MINUTES } from "@/server/modules/timesheets/constants";
import { hoursMinutes, splitMinutes } from "../lib/time";

type PlannedKey = "proposedMinutes" | "approvedMinutes" | "estimatedMinutes";
const LABELS: Record<PlannedKey, string> = {
  proposedMinutes: "Proposed (client)",
  approvedMinutes: "Approved (client)",
  estimatedMinutes: "Estimated (development)",
};

export interface PlannedHoursData {
  projectId: string;
  taskId: string | null;
  version: number | null;
  /** Only the readable values; null = not set. */
  values: Partial<Record<PlannedKey, number | null>>;
  editable: PlannedKey[];
}

/**
 * Edit planned hours. An empty field means "not set", which is different
 * from an explicit 0. Only changed values are sent, with the version the
 * dialog opened with (a concurrent change is reported as a conflict).
 */
export function PlannedHoursButton({ data }: { data: PlannedHoursData }) {
  const [open, setOpen] = useState(false);
  if (data.editable.length === 0) return null;
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        <IconPencil className="size-4" aria-hidden />
        Edit planned hours
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          {open && <PlannedBody key={`${data.taskId ?? data.projectId}:${data.version ?? 0}`} data={data} onClose={() => setOpen(false)} />}
        </DialogContent>
      </Dialog>
    </>
  );
}

function PlannedBody({ data, onClose }: { data: PlannedHoursData; onClose: () => void }) {
  const { run, isPending, error } = useServerAction();
  const [fields, setFields] = useState<Record<PlannedKey, { h: string; m: string }>>(() => ({
    proposedMinutes: splitMinutes(data.values.proposedMinutes ?? null),
    approvedMinutes: splitMinutes(data.values.approvedMinutes ?? null),
    estimatedMinutes: splitMinutes(data.values.estimatedMinutes ?? null),
  }));
  const [problem, setProblem] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const changes: Partial<Record<PlannedKey, number | null>> = {};
    for (const k of data.editable) {
      const f = fields[k];
      let v: number | null = null;
      if (f.h.trim() !== "" || f.m.trim() !== "") {
        const r = hoursMinutes(f.h, f.m, { min: 0, max: MAX_PLANNED_MINUTES });
        if (!r.ok) {
          setProblem(`${LABELS[k]}: ${r.message}`);
          return;
        }
        v = r.minutes;
      }
      if (v !== (data.values[k] ?? null)) changes[k] = v;
    }
    setProblem(null);
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    const res = await run(
      () =>
        setPlannedHoursAction({
          projectId: data.projectId,
          taskId: data.taskId,
          expectedVersion: data.version,
          ...changes,
        }),
      { success: "Planned hours saved." },
    );
    if (res.ok) onClose();
  }

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <DialogHeader>
        <DialogTitle>Planned hours</DialogTitle>
        <DialogDescription>Leave a value empty for “not set”; enter 0 for an explicit zero.</DialogDescription>
      </DialogHeader>
      {data.editable.map((k) => (
        <fieldset key={k} className="space-y-1">
          <legend className="text-sm font-medium">{LABELS[k]}</legend>
          <div className="flex items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor={`ph-${k}-h`} className="text-xs">
                Hours
              </Label>
              <Input
                id={`ph-${k}-h`}
                inputMode="numeric"
                value={fields[k].h}
                onChange={(e) => setFields((s) => ({ ...s, [k]: { ...s[k], h: e.target.value } }))}
                className="w-28"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`ph-${k}-m`} className="text-xs">
                Minutes
              </Label>
              <Input
                id={`ph-${k}-m`}
                inputMode="numeric"
                value={fields[k].m}
                onChange={(e) => setFields((s) => ({ ...s, [k]: { ...s[k], m: e.target.value } }))}
                className="w-20"
              />
            </div>
          </div>
        </fieldset>
      ))}
      {(problem || error) && (
        <p role="alert" className="text-sm text-destructive">
          {problem ?? error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isPending}>
          {isPending ? "Saving…" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** The project's billing default for new entries (billing Read to see it). */
export function BillingDefaultControl({
  projectId,
  version,
  billableByDefault,
  canEdit,
}: {
  projectId: string;
  version: number | null;
  billableByDefault: boolean;
  canEdit: boolean;
}) {
  const { run, isPending } = useServerAction();
  return (
    <div className="flex items-center gap-2">
      <Switch
        id="billing-default"
        checked={billableByDefault}
        disabled={!canEdit || isPending}
        onCheckedChange={(v) =>
          void run(() => setBillingDefaultAction({ projectId, expectedVersion: version, billableByDefault: v }), {
            success: "Billing default saved.",
          })
        }
      />
      <Label htmlFor="billing-default" className="font-normal">
        New time entries are billable by default
      </Label>
    </div>
  );
}
