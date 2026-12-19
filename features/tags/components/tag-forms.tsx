"use client";

// Dialogs of a tag: create, edit, change status and correct the commission.
// The server decides on everything; these only offer what it allowed.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import {
  ConfirmWarnings,
  DialogButton,
  Field,
  FormDialog,
  ReasonField,
  useConfirmedSubmit,
  useFinanceAction,
} from "@/features/finance/components/form-dialog";
import type { Ref } from "@/features/finance/components/ledger-forms";
import { AsyncCombobox } from "@/features/timesheets/components/async-combobox";
import { formatAmount } from "@/lib/currency";
import {
  changeTagStatusAction,
  correctCommissionAction,
  createTagAction,
  eligibleDevelopersAction,
  rateOnDateAction,
  updateTagAction,
} from "@/server/modules/tags/actions";
import {
  NOTES_MAX,
  REASON_MAX,
  type TagWarning,
} from "@/server/modules/tags/constants";
import type { TagFormContext } from "@/server/modules/tags/options-service";
import type { TagStatus } from "@/server/modules/tags/schema";
import type { TagWriteResult } from "@/server/modules/tags/tag-service";
import { TRANSITIONS, UNDO, WARNING_LABELS } from "../lib/labels";
import { projectLoad, taskLoad } from "../lib/pickers";

/**
 * Checkboxes of the project's eligible developers. People in `current` stay
 * listed although they are no longer eligible. Remount it (key) for another
 * project.
 */
function DeveloperPicker({
  projectId,
  current = [],
  value,
  onChange,
}: {
  projectId: string;
  current?: Ref[];
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const [eligible, setEligible] = useState<Ref[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void eligibleDevelopersAction({ projectId })
      .then((res) => {
        if (!live) return;
        if (res.ok)
          setEligible(
            res.data.map((d) => ({ id: d.userId, label: d.name })),
          );
        else setError(res.message);
      })
      .catch(() => {
        if (live) setError("The developers could not be loaded.");
      });
    return () => {
      live = false;
    };
  }, [projectId]);

  const former = current.filter(
    (c) => eligible && !eligible.some((e) => e.id === c.id),
  );
  const options = [
    ...(eligible ?? []),
    ...former.map((f) => ({ ...f, label: `${f.label} (no longer eligible)` })),
  ];
  return (
    <fieldset className="space-y-2 sm:col-span-2">
      <legend className="text-sm font-medium">Developers</legend>
      <p className="text-xs text-muted-foreground">
        The project owner and current team members who are active. A commission
        is split equally between the selected developers.
      </p>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : eligible === null ? (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          Loading…
        </p>
      ) : options.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This project has no active developers.
        </p>
      ) : (
        <div className="grid max-h-48 gap-2 overflow-y-auto rounded-md border p-3 sm:grid-cols-2">
          {options.map((o) => (
            <div key={o.id} className="flex items-center gap-2">
              <Checkbox
                id={`dev-${o.id}`}
                checked={value.includes(o.id)}
                onCheckedChange={(on) =>
                  onChange(
                    on === true
                      ? [...value, o.id]
                      : value.filter((x) => x !== o.id),
                  )
                }
              />
              <Label htmlFor={`dev-${o.id}`} className="font-normal">
                {o.label}
              </Label>
            </div>
          ))}
        </div>
      )}
    </fieldset>
  );
}

// ---------------------------------------------------------------- create and edit

/** A tag as the server sent it to this viewer (hidden values are absent). */
export interface TagData {
  id: string;
  version: number;
  status: TagStatus;
  statusDate: string;
  requestedOn: string;
  project: Ref;
  task: Ref | null;
  application: Ref;
  customerEmail?: string;
  notes?: string | null;
  developers?: Ref[];
}

export function NewTagButton({
  context,
  project,
  task,
}: {
  context: TagFormContext;
  /** Given on a project or task page: cannot be changed there. */
  project?: Ref;
  task?: Ref;
}) {
  return (
    <DialogButton label="New tag" variant="default">
      {(close) => (
        <TagForm
          context={context}
          project={project}
          task={task}
          onClose={close}
        />
      )}
    </DialogButton>
  );
}

export function EditTagButton({
  context,
  tag,
}: {
  context: TagFormContext;
  tag: TagData;
}) {
  return (
    <DialogButton label="Edit">
      {(close) => <TagForm context={context} tag={tag} onClose={close} />}
    </DialogButton>
  );
}

function TagForm({
  context,
  tag,
  project: givenProject,
  task: givenTask,
  onClose,
}: {
  context: TagFormContext;
  /** The tag to edit; absent creates one. */
  tag?: TagData;
  project?: Ref;
  task?: Ref;
  onClose: () => void;
}) {
  const [project, setProject] = useState<Ref | null>(
    tag?.project ?? givenProject ?? null,
  );
  const [task, setTask] = useState<Ref | null>(tag?.task ?? givenTask ?? null);
  const [email, setEmail] = useState(tag?.customerEmail ?? "");
  const [application, setApplication] = useState(tag?.application.id ?? "");
  const [requestedOn, setRequestedOn] = useState(
    tag?.requestedOn ?? context.today,
  );
  const [notes, setNotes] = useState(tag?.notes ?? "");
  const [developers, setDevelopers] = useState(
    (tag?.developers ?? []).map((d) => d.id),
  );
  const { submit, isPending, error, ask } = useConfirmedSubmit<
    TagWarning,
    TagWriteResult
  >(tag ? updateTagAction : createTagAction);

  // After Pending only the task and the notes can change.
  const pending = !tag || tag.status === "pending";
  // Only editable values are sent: each one needs its own permission.
  const values = {
    ...(context.tasks ? { taskId: task?.id ?? null } : {}),
    ...(pending ? { requestedOn } : {}),
    ...(pending && context.customer
      ? { customerEmail: email, zohoApplicationId: application }
      : {}),
    ...(context.notes ? { notes } : {}),
    ...(pending && context.developers
      ? { developerUserIds: [...developers].sort() }
      : {}),
  };
  const body = tag
    ? { tagId: tag.id, expectedVersion: tag.version, ...values }
    : { projectId: project?.id ?? "", ...values };
  const confirming = ask?.key === JSON.stringify(body);
  // An application deactivated since stays selectable on its own tag.
  const applications =
    tag && !context.applications.some((a) => a.value === tag.application.id)
      ? [
          ...context.applications,
          {
            value: tag.application.id,
            label: tag.application.label,
            active: false,
          },
        ]
      : context.applications;

  return (
    <FormDialog
      title={tag ? "Edit tag" : "New tag"}
      description={
        tag
          ? pending
            ? "The project of a tag cannot change."
            : "Only the task and the notes can change once a tag is no longer pending."
          : "A new tag is pending until it is tagged, tagged before or rejected."
      }
      submitLabel={confirming ? "Confirm and save" : "Save"}
      disabled={!project || (pending && context.customer && !application)}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        if (await submit(body)) {
          toast.success(tag ? "Tag updated." : "Tag created.");
          onClose();
        }
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {!tag && !givenProject && (
          <Field id="tag-project" label="Project">
            <AsyncCombobox
              id="tag-project"
              value={project?.id ?? ""}
              selectedLabel={project?.label ?? null}
              onChange={(id, label) => {
                setProject(id ? { id, label: label ?? "" } : null);
                setTask(null);
                setDevelopers([]);
              }}
              load={projectLoad("entry")}
              placeholder="Choose a project"
              searchPlaceholder="Search projects…"
            />
          </Field>
        )}
        {context.tasks && (
          <Field id="tag-task" label="Task" optional>
            <AsyncCombobox
              key={project?.id ?? "none"}
              id="tag-task"
              value={task?.id ?? ""}
              selectedLabel={task?.label ?? null}
              onChange={(id, label) =>
                setTask(id ? { id, label: label ?? "" } : null)
              }
              load={taskLoad(project?.id ?? "")}
              placeholder={project ? "No task" : "Choose a project first"}
              searchPlaceholder="Search tasks…"
              allowClear
              clearLabel="No task"
              disabled={!project}
            />
          </Field>
        )}
        {pending && context.customer && (
          <>
            <Field id="tag-email" label="Customer email">
              <Input
                id="tag-email"
                type="email"
                autoComplete="off"
                required
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
            <Field id="tag-application" label="Zoho application">
              <OptionCombobox
                id="tag-application"
                value={application}
                onChange={setApplication}
                options={applications}
                placeholder="Choose an application"
                allowClear={false}
              />
            </Field>
          </>
        )}
        {pending && (
          <Field id="tag-requested" label="Request date">
            <Input
              id="tag-requested"
              type="date"
              required
              max={context.today}
              value={requestedOn}
              onChange={(e) => setRequestedOn(e.target.value)}
            />
          </Field>
        )}
        {pending && context.developers && project && (
          <DeveloperPicker
            key={project.id}
            projectId={project.id}
            current={tag?.developers}
            value={developers}
            onChange={setDevelopers}
          />
        )}
        {context.notes && (
          <Field id="tag-notes" label="Notes" optional wide>
            <Textarea
              id="tag-notes"
              maxLength={NOTES_MAX}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </Field>
        )}
      </div>
      {confirming && (
        <ConfirmWarnings warnings={ask.warnings} labels={WARNING_LABELS} />
      )}
    </FormDialog>
  );
}

// ---------------------------------------------------------------- status

/** The rate of the chosen date; a missing rate is never shown as zero. */
function RatePreview({
  applicationId,
  date,
}: {
  applicationId: string;
  date: string;
}) {
  const [found, setFound] = useState<{ date: string; text: string } | null>(
    null,
  );
  useEffect(() => {
    if (!date) return;
    let live = true;
    const show = (text: string) => {
      if (live) setFound({ date, text });
    };
    void rateOnDateAction({ zohoApplicationId: applicationId, date })
      .then((res) =>
        show(
          !res.ok
            ? res.message
            : res.data.rateAmount === null
              ? "There is no commission rate on this date, so the tag cannot be marked as tagged. Add a rate first."
              : Number(res.data.rateAmount) === 0
                ? "The rate on this date is zero: the tag earns no commission."
                : `Commission on this date: ${formatAmount(res.data.rateAmount, "USD")}, split equally.`,
        ),
      )
      .catch(() => show("The rate could not be loaded."));
    return () => {
      live = false;
    };
  }, [applicationId, date]);
  if (!date) return null;
  return (
    <p className="text-sm" aria-live="polite">
      {found?.date === date ? found.text : "Loading the commission rate…"}
    </p>
  );
}

export interface StatusTarget {
  id: string;
  version: number;
  status: TagStatus;
  statusDate: string;
  requestedOn: string;
  applicationId: string;
}

/** One button per status change the server offers for this tag. */
export function StatusActions({
  tag,
  transitions,
  today,
  showRate,
}: {
  tag: StatusTarget;
  transitions: TagStatus[];
  today: string;
  /** The viewer may read commission amounts. */
  showRate: boolean;
}) {
  return transitions.map((to) => {
    const undo = tag.status === "tagged" && to === "pending";
    return (
      <DialogButton
        key={to}
        label={undo ? UNDO.action : TRANSITIONS[to].action}
        variant={to === "tagged" ? "default" : "outline"}
      >
        {(close) => (
          <StatusForm
            tag={tag}
            to={to}
            undo={undo}
            today={today}
            showRate={showRate}
            onClose={close}
          />
        )}
      </DialogButton>
    );
  });
}

function StatusForm({
  tag,
  to,
  undo,
  today,
  showRate,
  onClose,
}: {
  tag: StatusTarget;
  to: TagStatus;
  undo: boolean;
  today: string;
  showRate: boolean;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState("");
  const { action, dateLabel, description } = TRANSITIONS[to];
  const needsReason = to !== "tagged" && to !== "tagged_before";
  return (
    <FormDialog
      title={undo ? UNDO.action : action}
      description={undo ? UNDO.description : description}
      submitLabel={undo ? UNDO.action : action}
      destructive={undo || to === "disassociated"}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            changeTagStatusAction({
              tagId: tag.id,
              expectedVersion: tag.version,
              status: to,
              effectiveOn: to === "pending" ? null : date,
              reason: needsReason ? reason : null,
            }),
          "Status changed.",
        );
        if (res.ok) onClose();
      }}
    >
      {to !== "pending" && (
        <Field id="status-date" label={dateLabel}>
          <Input
            id="status-date"
            type="date"
            required
            min={to === "disassociated" ? tag.statusDate : tag.requestedOn}
            max={today}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </Field>
      )}
      {to === "tagged" && showRate && (
        <RatePreview applicationId={tag.applicationId} date={date} />
      )}
      {needsReason && (
        <ReasonField
          id="status-reason"
          value={reason}
          onChange={setReason}
          max={REASON_MAX}
        />
      )}
    </FormDialog>
  );
}

// ---------------------------------------------------------------- correction

export function CorrectCommissionButton({
  tagId,
  version,
  projectId,
  developers,
}: {
  tagId: string;
  version: number;
  projectId: string;
  /** Who shares the commission in force now. */
  developers: Ref[];
}) {
  return (
    <DialogButton label="Correct commission">
      {(close) => (
        <CorrectionForm
          tagId={tagId}
          version={version}
          projectId={projectId}
          current={developers}
          onClose={close}
        />
      )}
    </DialogButton>
  );
}

function CorrectionForm({
  tagId,
  version,
  projectId,
  current,
  onClose,
}: {
  tagId: string;
  version: number;
  projectId: string;
  current: Ref[];
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [developers, setDevelopers] = useState(current.map((d) => d.id));
  const [recalculate, setRecalculate] = useState(false);
  const [reason, setReason] = useState("");
  return (
    <FormDialog
      title="Correct commission"
      description="The commission in force is reversed and a new one is recorded on the same date, so an earlier month's figures can change. Nothing is overwritten. Amounts always come from the commission rates."
      submitLabel="Reverse and record again"
      destructive
      disabled={developers.length === 0}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            correctCommissionAction({
              tagId,
              expectedVersion: version,
              developerUserIds: developers,
              recalculateRate: recalculate,
              reason,
            }),
          "Commission corrected.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <DeveloperPicker
          projectId={projectId}
          current={current}
          value={developers}
          onChange={setDevelopers}
        />
        <div className="flex items-start gap-2 sm:col-span-2">
          <Checkbox
            id="correct-rate"
            checked={recalculate}
            onCheckedChange={(on) => setRecalculate(on === true)}
          />
          <Label htmlFor="correct-rate" className="font-normal">
            Use the rate now recorded for the tagged date, instead of the rate
            of the earlier commission
          </Label>
        </div>
        <ReasonField
          id="correct-reason"
          value={reason}
          onChange={setReason}
          max={REASON_MAX}
        />
      </div>
    </FormDialog>
  );
}
