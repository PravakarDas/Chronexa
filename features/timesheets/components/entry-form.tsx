"use client";

import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useServerAction } from "@/features/access/lib/use-server-action";
import {
  createTimeEntryAction,
  timeEntryFormContextAction,
  updateTimeEntryAction,
} from "@/server/modules/timesheets/actions";
import {
  ENTRY_DESCRIPTION_MAX,
  ENTRY_WARNING_LABELS,
  type EntryWarning,
  MAX_SESSIONS_PER_ENTRY,
  REASON_MAX,
} from "@/server/modules/timesheets/constants";
import type { EntryFormContext } from "@/server/modules/timesheets/options-service";
import { employeeLoad, projectLoad, taskLoad } from "../lib/pickers";
import {
  type SessionDraft,
  checkSessions,
  companyNow,
  hours,
  hoursMinutes,
  splitMinutes,
} from "../lib/time";
import { AsyncCombobox } from "./async-combobox";

/** The entry being edited, as the server rendered it for this viewer. */
export interface EntryFormEntry {
  id: string;
  version: number;
  projectId: string;
  projectLabel: string;
  taskId: string | null;
  /** null when the task is not visible ("Restricted task"). */
  taskLabel: string | null;
  employeeName: string;
  workDate: string;
  mode: "duration" | "sessions";
  durationMinutes: number;
  enteredMinutes: number | null;
  /** Current sessions as company-local clock times. */
  sessions: SessionDraft[];
  overrideMinutes: number | null;
  overrideReason: string | null;
  description: string | null;
  /** Present only with billing Read. */
  billableMinutes?: number;
  canEditBilling: boolean;
}

export interface EntryFormDefaults {
  project?: { id: string; label: string };
  task?: { id: string; label: string };
  workDate?: string;
}

const ALLOCATIONS = ["default", "all", "none", "split"] as const;
type Allocation = (typeof ALLOCATIONS)[number];
const isAllocation = (v: string): v is Allocation => ALLOCATIONS.some((a) => a === v);

const DURATION_LOCKED =
  "Changing the duration of this entry needs permission to edit billing. You can still change the task, date, note and sessions, as long as the total stays the same.";

/**
 * Record or edit time. Mounted fresh for each opening (keyed), so closing
 * discards unsaved changes and the version sent is the one the session
 * started with: a concurrent change is reported as a conflict on save.
 */
export function TimeEntryDialog({
  open,
  onOpenChange,
  entry,
  defaults = {},
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  entry: EntryFormEntry | null;
  defaults?: EntryFormDefaults;
}) {
  const session = entry ? `${entry.id}:${entry.version}` : `new:${defaults.project?.id ?? ""}:${defaults.task?.id ?? ""}`;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        {open && <EntryFormBody key={session} entry={entry} defaults={defaults} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function EntryFormBody({
  entry: openedEntry,
  defaults,
  onClose,
}: {
  entry: EntryFormEntry | null;
  defaults: EntryFormDefaults;
  onClose: () => void;
}) {
  const { run, isPending, error } = useServerAction();
  const [entry] = useState(openedEntry);
  const editing = entry !== null;

  const [project, setProject] = useState<{ id: string; label: string } | null>(
    entry ? { id: entry.projectId, label: entry.projectLabel } : (defaults.project ?? null),
  );
  const [task, setTask] = useState<{ id: string; label: string | null } | null>(
    entry?.taskId ? { id: entry.taskId, label: entry.taskLabel } : (defaults.task ?? null),
  );
  const [employee, setEmployee] = useState<{ id: string; label: string } | null>(null);
  const [workDate, setWorkDate] = useState(entry?.workDate ?? defaults.workDate ?? "");
  const [mode, setMode] = useState<"duration" | "sessions">(entry?.mode ?? "duration");
  // Prefilled with the current duration, also for a sessions entry switched to duration.
  const initialDuration = splitMinutes(entry?.durationMinutes ?? null);
  const [durH, setDurH] = useState(initialDuration.h);
  const [durM, setDurM] = useState(initialDuration.m);
  const [sessions, setSessions] = useState<SessionDraft[]>(
    entry?.sessions.length ? entry.sessions : [{ start: "", end: "", fullDay: false }],
  );
  const initialOverride = splitMinutes(entry?.overrideMinutes);
  const [override, setOverride] = useState(entry?.overrideMinutes != null);
  const [ovH, setOvH] = useState(initialOverride.h);
  const [ovM, setOvM] = useState(initialOverride.m);
  const [ovReason, setOvReason] = useState(entry?.overrideReason ?? "");
  const [description, setDescription] = useState(entry?.description ?? "");
  const initialAllocation: Allocation = !entry || entry.billableMinutes === undefined
    ? "default"
    : entry.billableMinutes === entry.durationMinutes
      ? "all"
      : entry.billableMinutes === 0
        ? "none"
        : "split";
  const [allocation, setAllocation] = useState<Allocation>(initialAllocation);
  const initialSplit = splitMinutes(entry?.billableMinutes);
  const [splitH, setSplitH] = useState(initialSplit.h);
  const [splitM, setSplitM] = useState(initialSplit.m);
  const [billingTouched, setBillingTouched] = useState(false);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // Context of the chosen project (today, billing, who time can be recorded for).
  const [ctx, setCtx] = useState<(EntryFormContext & { forProject: string | null }) | null>(null);
  const [ctxError, setCtxError] = useState<string | null>(null);
  const projectId = project?.id ?? null;
  useEffect(() => {
    let live = true;
    void timeEntryFormContextAction({ projectId }).then((res) => {
      if (!live) return;
      if (res.ok) {
        setCtx({ ...res.data, forProject: projectId });
        setCtxError(null);
      } else {
        setCtxError(res.message);
      }
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  const ready = ctx !== null && ctx.forProject === projectId;
  const canEditBilling = editing ? entry.canEditBilling : (ctx?.billing.canEdit ?? false);

  // One idempotency key per distinct request body: retrying the same input
  // replays safely; changed input is a new request.
  const lastAttempt = useRef<{ body: string; id: string } | null>(null);

  const durationParsed = hoursMinutes(durH, durM);
  const sessionsCheck = checkSessions(sessions, workDate || (ctx?.today ?? ""), null);
  const overrideParsed = hoursMinutes(ovH, ovM);
  const effective: number | null =
    mode === "duration"
      ? durationParsed.ok
        ? durationParsed.minutes
        : null
      : override
        ? overrideParsed.ok
          ? overrideParsed.minutes
          : null
        : sessionsCheck.total;
  const durationChanged = editing && effective !== null && effective !== entry.durationMinutes;

  function billableToSend(minutes: number): number | null | undefined {
    if (!canEditBilling) return undefined;
    if (editing && !billingTouched) return undefined; // keep (or reapply) the classification
    switch (allocation) {
      case "default":
        return undefined;
      case "all":
        return minutes;
      case "none":
        return 0;
      case "split": {
        const s = hoursMinutes(splitH, splitM, { min: 0, max: minutes });
        return s.ok ? s.minutes : Number.NaN;
      }
    }
  }

  function validate(): string | null {
    if (!project) return "Choose a project.";
    if (!workDate) return "Choose the work date.";
    if (ctx && workDate > ctx.today) return "Time cannot be recorded for a future date.";
    if (mode === "duration" && !durationParsed.ok) return durationParsed.message;
    if (mode === "sessions") {
      const now = ctx ? companyNow(ctx.timeZone) : null;
      const c = checkSessions(sessions, workDate, now);
      if (c.problem) return c.problem;
      if (override) {
        if (!overrideParsed.ok) return `Override: ${overrideParsed.message}`;
        if (!ovReason.trim()) return "Enter the reason for the override.";
      }
    }
    if (effective === null) return "Enter the time.";
    if (editing && !canEditBilling && durationChanged) return DURATION_LOCKED;
    if (editing && canEditBilling && durationChanged && initialAllocation === "split" && !billingTouched) {
      return "This entry is split between billable and non-billable time: enter the billable time for the new duration.";
    }
    const b = billableToSend(effective);
    if (typeof b === "number" && Number.isNaN(b)) return "Billable time must be between zero and the entry's duration.";
    return null;
  }

  function timePayload() {
    return mode === "duration"
      ? { mode, duration: effective ?? 0 }
      : { mode, sessions: sessions.map((s) => ({ start: s.start, end: s.fullDay ? s.start : s.end, fullDay: s.fullDay })) };
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const p = validate();
    setProblem(p);
    if (p || !project || effective === null) return;
    const billable = billableToSend(effective);
    const overridePart =
      mode === "sessions"
        ? override && overrideParsed.ok
          ? { overrideMinutes: overrideParsed.minutes, overrideReason: ovReason }
          : { overrideMinutes: null, overrideReason: null }
        : {};
    const onWarnings = (w: EntryWarning[]) => {
      for (const code of w) toast.warning(ENTRY_WARNING_LABELS[code]);
    };
    const handleConflict = (res: { ok: false; code: string; details?: Record<string, unknown> }) => {
      const w = res.details?.warnings;
      if (res.code === "CONFLICT" && Array.isArray(w) && w.includes("duplicate")) setNeedsConfirm(true);
    };

    if (!entry) {
      const body = {
        projectId: project.id,
        taskId: task?.id ?? null,
        employeeUserId: employee && ctx && employee.id !== ctx.me.userId ? employee.id : null,
        workDate,
        ...timePayload(),
        ...overridePart,
        ...(billable !== undefined ? { billableMinutes: billable } : {}),
        description,
        confirmDuplicate,
      };
      const key = JSON.stringify(body);
      const requestId = lastAttempt.current?.body === key ? lastAttempt.current.id : crypto.randomUUID();
      lastAttempt.current = { body: key, id: requestId };
      const res = await run(() => createTimeEntryAction({ requestId, ...body }), { success: "Time recorded." });
      if (res.ok) {
        onWarnings(res.data.warnings);
        onClose();
      } else handleConflict(res);
      return;
    }

    // Only changed properties are sent.
    const changes: Record<string, unknown> = {};
    if ((task?.id ?? null) !== entry.taskId) changes.taskId = task?.id ?? null;
    if (workDate !== entry.workDate) changes.workDate = workDate;
    const sessionsChanged =
      JSON.stringify(sessions) !== JSON.stringify(entry.sessions);
    if (mode !== entry.mode || (mode === "duration" && effective !== entry.durationMinutes) || (mode === "sessions" && sessionsChanged)) {
      Object.assign(changes, timePayload());
    }
    if (mode === "sessions") {
      const ov = override && overrideParsed.ok ? overrideParsed.minutes : null;
      if (ov !== entry.overrideMinutes || (ov !== null && ovReason.trim() !== (entry.overrideReason ?? ""))) {
        Object.assign(changes, overridePart);
      }
    }
    if (description !== (entry.description ?? "")) changes.description = description;
    if (billable !== undefined) changes.billableMinutes = billable;
    if (Object.keys(changes).length === 0) {
      setProblem("Nothing to change.");
      return;
    }
    const res = await run(
      () => updateTimeEntryAction({ entryId: entry.id, expectedVersion: entry.version, ...changes, confirmDuplicate }),
      { success: "Time entry saved." },
    );
    if (res.ok) {
      onWarnings(res.data.warnings);
      onClose();
    } else handleConflict(res);
  }

  const setSession = (i: number, patch: Partial<SessionDraft>) =>
    setSessions((list) => list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const durationLocked = editing && !canEditBilling;

  return (
    <form onSubmit={submit} className="space-y-4" noValidate>
      <DialogHeader>
        <DialogTitle>{editing ? "Edit time entry" : "Record time"}</DialogTitle>
        <DialogDescription>
          {editing
            ? `${entry.employeeName} · ${entry.projectLabel}. Times are in the company time zone${ctx ? ` (${ctx.timeZone})` : ""}.`
            : `Times are in the company time zone${ctx ? ` (${ctx.timeZone})` : ""}.`}
        </DialogDescription>
      </DialogHeader>

      {ctxError && (
        <p role="alert" className="rounded-md border border-destructive/50 p-3 text-sm text-destructive">
          {ctxError}
        </p>
      )}
      {durationLocked && (
        <p role="note" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {DURATION_LOCKED}
        </p>
      )}

      {!editing && (
        <div className="space-y-2">
          <Label htmlFor="te-project">Project</Label>
          <AsyncCombobox
            id="te-project"
            value={project?.id ?? ""}
            selectedLabel={project?.label ?? null}
            onChange={(v, label) => {
              setProject(v ? { id: v, label: label ?? "" } : null);
              setTask(null); // tasks belong to one project
              setEmployee(null);
            }}
            load={projectLoad("entry")}
            placeholder="Choose a project"
            searchPlaceholder="Search projects…"
          />
        </div>
      )}

      {!editing && ready && ctx.recordForOthers && project && (
        <div className="space-y-2">
          <Label htmlFor="te-employee">Employee</Label>
          <AsyncCombobox
            key={`${project.id}:${workDate}`}
            id="te-employee"
            value={employee?.id ?? ctx.me.userId}
            selectedLabel={employee?.label ?? ctx.me.name}
            onChange={(v, label) => setEmployee(v ? { id: v, label: label ?? "" } : null)}
            load={employeeLoad({ purpose: "entry", projectId: project.id, workDate: workDate || ctx.today })}
            placeholder="Choose an employee"
            searchPlaceholder="Search employees…"
          />
          <p className="text-xs text-muted-foreground">
            Employees eligible in this project on the work date. You can always record your own time.
          </p>
        </div>
      )}

      {(ctx?.tasksAvailable ?? true) && (
        <div className="space-y-2">
          <Label htmlFor="te-task">Task (optional)</Label>
          <AsyncCombobox
            key={project?.id ?? "none"}
            id="te-task"
            value={task?.id ?? ""}
            selectedLabel={task ? (task.label ?? "Restricted task") : null}
            onChange={(v, label) => setTask(v ? { id: v, label } : null)}
            load={taskLoad(project?.id ?? "")}
            placeholder={project ? "Project-level time (no task)" : "Choose a project first"}
            searchPlaceholder="Search tasks…"
            allowClear
            clearLabel="No task (project-level time)"
            disabled={!project}
          />
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="te-date">Work date</Label>
          <Input
            id="te-date"
            type="date"
            value={workDate}
            max={ctx?.today}
            onChange={(e) => setWorkDate(e.target.value)}
            required
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="te-mode">Enter time as</Label>
          <Select value={mode} onValueChange={(v) => setMode(v === "sessions" ? "sessions" : "duration")}>
            <SelectTrigger id="te-mode" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="duration">Duration</SelectItem>
              <SelectItem value="sessions">Work sessions</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {mode === "duration" ? (
        <fieldset className="space-y-2" disabled={durationLocked}>
          <legend className="text-sm font-medium">Duration</legend>
          <HoursMinutes idPrefix="te-dur" h={durH} m={durM} onH={setDurH} onM={setDurM} />
        </fieldset>
      ) : (
        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Work sessions</legend>
          {sessions.map((s, i) => {
            const row = sessionsCheck.rows[i];
            return (
              <div key={i} className="flex flex-wrap items-end gap-3 rounded-md border p-3">
                <div className="space-y-1">
                  <Label htmlFor={`te-s${i}-start`} className="text-xs">
                    Start
                  </Label>
                  <Input
                    id={`te-s${i}-start`}
                    type="time"
                    value={s.start}
                    onChange={(e) => setSession(i, s.fullDay ? { start: e.target.value, end: e.target.value } : { start: e.target.value })}
                    className="w-32"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`te-s${i}-end`} className="text-xs">
                    End
                  </Label>
                  <Input
                    id={`te-s${i}-end`}
                    type="time"
                    value={s.fullDay ? s.start : s.end}
                    disabled={s.fullDay}
                    onChange={(e) => setSession(i, { end: e.target.value })}
                    className="w-32"
                  />
                </div>
                <div className="flex items-center gap-2 pb-2">
                  <Checkbox
                    id={`te-s${i}-full`}
                    checked={s.fullDay}
                    onCheckedChange={(c) => setSession(i, { fullDay: c === true, end: c === true ? s.start : s.end })}
                  />
                  <Label htmlFor={`te-s${i}-full`} className="text-xs font-normal">
                    Full 24 hours
                  </Label>
                </div>
                <p className="min-w-24 pb-2 text-sm text-muted-foreground" aria-live="polite">
                  {row && "minutes" in row
                    ? `${hours(row.minutes)}${row.endsNextDay && !s.fullDay ? " (ends next day)" : ""}`
                    : s.start || s.end
                      ? (row?.message ?? "")
                      : ""}
                </p>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove session ${i + 1}`}
                  disabled={sessions.length === 1}
                  onClick={() => setSessions((list) => list.filter((_, j) => j !== i))}
                >
                  <IconTrash className="size-4" aria-hidden />
                </Button>
              </div>
            );
          })}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={sessions.length >= MAX_SESSIONS_PER_ENTRY}
              onClick={() => setSessions((list) => [...list, { start: "", end: "", fullDay: false }])}
            >
              <IconPlus className="size-4" aria-hidden />
              Add session
            </Button>
            <p className="text-sm">
              Calculated: <strong>{sessionsCheck.total !== null ? hours(sessionsCheck.total) : "—"}</strong>
            </p>
          </div>
          <p className="text-xs text-muted-foreground">
            An end before the start means the session ends the next day. Same start and end needs “Full 24 hours”.
          </p>
          <div className="flex items-center gap-2">
            <Checkbox id="te-override" checked={override} onCheckedChange={(c) => setOverride(c === true)} />
            <Label htmlFor="te-override" className="font-normal">
              Override the calculated duration
            </Label>
          </div>
          {override && (
            <div className="space-y-3 rounded-md border p-3">
              <HoursMinutes idPrefix="te-ov" h={ovH} m={ovM} onH={setOvH} onM={setOvM} />
              <div className="space-y-1">
                <Label htmlFor="te-ov-reason">Reason for the override</Label>
                <Textarea
                  id="te-ov-reason"
                  value={ovReason}
                  maxLength={REASON_MAX}
                  onChange={(e) => setOvReason(e.target.value)}
                  required
                />
              </div>
            </div>
          )}
        </fieldset>
      )}

      {canEditBilling && (editing ? entry.billableMinutes !== undefined : true) && (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Billing</legend>
          <Label htmlFor="te-billing" className="sr-only">
            Billable time
          </Label>
          <Select
            value={allocation}
            onValueChange={(v) => {
              if (!isAllocation(v)) return;
              setAllocation(v);
              setBillingTouched(true);
            }}
          >
            <SelectTrigger id="te-billing" className="w-full sm:w-72">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {!editing && (
                <SelectItem value="default">
                  {`Project default${ready && ctx.billing.defaultBillable !== undefined ? ` (${ctx.billing.defaultBillable ? "billable" : "non-billable"})` : ""}`}
                </SelectItem>
              )}
              <SelectItem value="all">All billable</SelectItem>
              <SelectItem value="none">Non-billable</SelectItem>
              <SelectItem value="split">Split</SelectItem>
            </SelectContent>
          </Select>
          {allocation === "split" && (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">Billable part; the rest is non-billable.</p>
              <HoursMinutes
                idPrefix="te-split"
                h={splitH}
                m={splitM}
                onH={(v) => {
                  setSplitH(v);
                  setBillingTouched(true);
                }}
                onM={(v) => {
                  setSplitM(v);
                  setBillingTouched(true);
                }}
              />
            </div>
          )}
          {editing && durationChanged && initialAllocation === "split" && !billingTouched && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              The duration changes: enter the billable time for the new duration.
            </p>
          )}
        </fieldset>
      )}

      <div className="space-y-2">
        <Label htmlFor="te-note">Note (optional)</Label>
        <Textarea
          id="te-note"
          value={description}
          maxLength={ENTRY_DESCRIPTION_MAX}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>

      {needsConfirm && (
        <div className="flex items-center gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-3">
          <Checkbox id="te-dup" checked={confirmDuplicate} onCheckedChange={(c) => setConfirmDuplicate(c === true)} />
          <Label htmlFor="te-dup" className="font-normal">
            {ENTRY_WARNING_LABELS.duplicate} Record it anyway.
          </Label>
        </div>
      )}

      {(problem || error) && (
        <p role="alert" className="text-sm text-destructive">
          {problem ?? error}
        </p>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={isPending || !ready}>
          {isPending ? "Saving…" : editing ? "Save" : "Record time"}
        </Button>
      </DialogFooter>
    </form>
  );
}

function HoursMinutes({
  idPrefix,
  h,
  m,
  onH,
  onM,
}: {
  idPrefix: string;
  h: string;
  m: string;
  onH: (v: string) => void;
  onM: (v: string) => void;
}) {
  return (
    <div className="flex items-end gap-2">
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-h`} className="text-xs">
          Hours
        </Label>
        <Input
          id={`${idPrefix}-h`}
          inputMode="numeric"
          pattern="[0-9]*"
          value={h}
          onChange={(e) => onH(e.target.value)}
          className="w-20"
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-m`} className="text-xs">
          Minutes
        </Label>
        <Input
          id={`${idPrefix}-m`}
          inputMode="numeric"
          pattern="[0-9]*"
          value={m}
          onChange={(e) => onM(e.target.value)}
          className="w-20"
        />
      </div>
    </div>
  );
}
