"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { type ComboOption, OptionCombobox } from "@/features/clients/components/option-combobox";
import type { ActionResult } from "@/server/core/action-result";
import { createProjectAction, updateProjectAction } from "@/server/modules/projects/actions";
import {
  CLIENT_NOTES_MAX,
  DESCRIPTION_MAX,
  INTERNAL_NOTES_MAX,
  PRIORITIES,
  PRIORITY_LABELS,
} from "@/server/modules/projects/constants";
import type { ProjectPriority, RecordVisibility } from "@/server/modules/projects/schema";
import { MarkdownEditor } from "./markdown-editor";
import { MultiCombobox } from "./multi-combobox";

const NONE = "__none";

export interface ProjectFormOptions {
  clients: { id: string; code: string; name: string; marketplaceId: string | null }[];
  marketplaces: ComboOption[];
  zohoApplications: ComboOption[];
  /** Possible owners (projects.view at All only); null: the owner cannot be chosen. */
  owners: ComboOption[] | null;
}

export interface ProjectFormValues {
  clientId: string;
  name: string;
  priority: ProjectPriority;
  ownerUserId: string;
  marketplaceId: string;
  plannedStartDate: string;
  deadline: string;
  zohoApplicationIds: string[];
  description: string;
  clientNotes: string;
  internalNotes: string;
  visibility: RecordVisibility;
}

type Duplicate = { id: string; code: string; name: string; archived: boolean };
type FieldErrors = Partial<Record<string, string>>;

function fieldErrorsOf(res: Extract<ActionResult<unknown>, { ok: false }>): FieldErrors {
  const out: FieldErrors = {};
  const field = res.details?.field as string | undefined;
  if (field) out[field] = res.message;
  for (const i of (res.details?.issues as { path: string; message: string }[] | undefined) ?? []) {
    if (i.path && !out[i.path]) out[i.path] = i.message;
  }
  return out;
}

type Props = {
  /** projects.manage_visibility: without it the portal setting is read-only. */
  canManageVisibility: boolean;
} & (
  | {
      mode: "create";
      options: ProjectFormOptions;
      /** Pre-selected client (from ?clientId=). */
      initialClientId?: string;
      notesEdit: boolean;
      currentUserId: string;
    }
  | {
      mode: "edit";
      projectId: string;
      version: number;
      /** Current values; notes are edited on the Notes tab. */
      initial: Omit<ProjectFormValues, "clientId" | "clientNotes" | "internalNotes">;
      options: ProjectFormOptions;
      onDone: () => void;
    }
);

/**
 * Create and edit form. On edit only changed fields are sent; notes are
 * edited on the Notes tab, so this form never sends them on edit.
 */
export function ProjectForm(props: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const { options } = props;
  const initialClient =
    props.mode === "create" ? options.clients.find((c) => c.id === props.initialClientId) : undefined;
  const [values, setValues] = useState<ProjectFormValues>(
    props.mode === "edit"
      ? { ...props.initial, clientId: "", clientNotes: "", internalNotes: "" }
      : {
          clientId: initialClient?.id ?? "",
          name: "",
          priority: "medium",
          ownerUserId: props.currentUserId,
          marketplaceId: initialClient?.marketplaceId ?? "",
          plannedStartDate: "",
          deadline: "",
          zohoApplicationIds: [],
          description: "",
          clientNotes: "",
          internalNotes: "",
          visibility: "internal",
        },
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [duplicates, setDuplicates] = useState<Duplicate[] | null>(null);

  function set<K extends keyof ProjectFormValues>(key: K, v: ProjectFormValues[K]) {
    setValues((s) => ({ ...s, [key]: v }));
    if (errors[key]) setErrors((e) => ({ ...e, [key]: undefined }));
    if (key === "name" || key === "clientId") setDuplicates(null);
  }

  function chooseClient(id: string) {
    const prev = options.clients.find((c) => c.id === values.clientId);
    const next = options.clients.find((c) => c.id === id);
    set("clientId", id);
    // Pre-fill the client's active marketplace unless the user picked a
    // different one. No later synchronisation with the client.
    if (!values.marketplaceId || values.marketplaceId === prev?.marketplaceId) {
      set("marketplaceId", next?.marketplaceId ?? "");
    }
  }

  function payload(confirmDuplicate: boolean): Record<string, unknown> {
    if (props.mode === "create") {
      return {
        clientId: values.clientId,
        name: values.name,
        priority: values.priority,
        ...(options.owners ? { ownerUserId: values.ownerUserId } : {}),
        marketplaceId: values.marketplaceId,
        plannedStartDate: values.plannedStartDate,
        deadline: values.deadline,
        zohoApplicationIds: values.zohoApplicationIds,
        description: values.description,
        clientNotes: values.clientNotes,
        ...(props.notesEdit ? { internalNotes: values.internalNotes } : {}),
        visibility: values.visibility,
        confirmDuplicate,
      };
    }
    const init = props.initial;
    const out: Record<string, unknown> = {
      projectId: props.projectId,
      expectedVersion: props.version,
      confirmDuplicate,
    };
    const keys = ["name", "priority", "marketplaceId", "plannedStartDate", "deadline", "description", "visibility"] as const;
    for (const k of keys) if (values[k] !== init[k]) out[k] = values[k];
    if (options.owners && values.ownerUserId !== init.ownerUserId) out.ownerUserId = values.ownerUserId;
    const a = [...values.zohoApplicationIds].sort().join();
    const b = [...init.zohoApplicationIds].sort().join();
    if (a !== b) out.zohoApplicationIds = values.zohoApplicationIds;
    return out;
  }

  function submit(confirmDuplicate = false) {
    setFormError(null);
    startTransition(async () => {
      const input = payload(confirmDuplicate);
      const res =
        props.mode === "create" ? await createProjectAction(input) : await updateProjectAction(input);
      if (!res.ok) {
        if (res.details?.reason === "possible_duplicate") {
          setDuplicates((res.details.duplicates as Duplicate[]) ?? []);
          return;
        }
        setErrors(fieldErrorsOf(res));
        setFormError(res.message);
        return;
      }
      setDuplicates(null);
      if (props.mode === "create") {
        const data = res.data as { projectId: string; code: string };
        toast.success(`Project ${data.code} created.`);
        router.push(`/projects/${data.projectId}`);
        return;
      }
      const data = res.data as { changed: boolean };
      toast.success(data.changed ? "Project updated." : "Nothing changed.");
      props.onDone();
      router.refresh();
    });
  }

  const err = (k: string) =>
    errors[k] ? (
      <p id={`${k}-error`} role="alert" className="text-sm text-destructive">
        {errors[k]}
      </p>
    ) : null;
  const clientOptions: ComboOption[] = options.clients.map((c) => ({
    value: c.id,
    label: `${c.name} (${c.code})`,
    active: true,
  }));

  return (
    <form
      className="max-w-3xl space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
      noValidate
    >
      {props.mode === "create" && (
        <div className="space-y-2">
          <Label htmlFor="project-client">Client</Label>
          {clientOptions.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              There is no active client you can create projects for. Projects need an active client that you own, or access to all clients.
            </p>
          ) : (
            <OptionCombobox
              id="project-client"
              value={values.clientId}
              onChange={chooseClient}
              options={clientOptions}
              placeholder="Choose a client"
              searchPlaceholder="Search clients…"
              allowClear={false}
              invalid={!!errors.clientId}
              disabled={pending}
            />
          )}
          {err("clientId")}
        </div>
      )}

      <div className="space-y-2">
        <Label htmlFor="project-name">Project name</Label>
        <Input
          id="project-name"
          value={values.name}
          onChange={(e) => set("name", e.target.value)}
          maxLength={200}
          required
          aria-invalid={!!errors.name}
          aria-describedby={errors.name ? "name-error" : undefined}
          disabled={pending}
        />
        {err("name")}
      </div>

      {duplicates && (
        <Alert>
          <AlertTitle>Possible duplicate</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>This client already has a project with this name:</p>
            <ul className="list-disc pl-5">
              {duplicates.map((d) => (
                <li key={d.id}>
                  <Link href={`/projects/${d.id}`} className="underline underline-offset-4" target="_blank">
                    {d.code} — {d.name}
                  </Link>
                  {d.archived && " (archived)"}
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button type="button" size="sm" disabled={pending} onClick={() => submit(true)}>
                {props.mode === "create" ? "Create anyway" : "Save anyway"}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setDuplicates(null)}>
                Change the name
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="project-priority">Priority</Label>
          <Select value={values.priority} onValueChange={(v) => set("priority", v as ProjectPriority)} disabled={pending}>
            <SelectTrigger id="project-priority" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PRIORITIES.map((p) => (
                <SelectItem key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {options.owners && (
          <div className="space-y-2">
            <Label htmlFor="project-owner">Owner</Label>
            <OptionCombobox
              id="project-owner"
              value={values.ownerUserId}
              onChange={(v) => set("ownerUserId", v)}
              options={options.owners}
              placeholder="Choose the owner"
              searchPlaceholder="Search employees…"
              allowClear={false}
              invalid={!!errors.ownerUserId}
              disabled={pending}
            />
            {err("ownerUserId")}
          </div>
        )}
        <div className="space-y-2">
          <Label htmlFor="project-marketplace">Marketplace</Label>
          <Select
            value={values.marketplaceId || NONE}
            onValueChange={(v) => set("marketplaceId", v === NONE ? "" : v)}
            disabled={pending}
          >
            <SelectTrigger id="project-marketplace" className="w-full" aria-invalid={!!errors.marketplaceId}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {options.marketplaces
                .filter((m) => m.active || m.value === values.marketplaceId)
                .map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                    {!m.active && " (inactive)"}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          {err("marketplaceId")}
        </div>
        <div className="space-y-2">
          <Label htmlFor="project-zoho">Zoho applications</Label>
          {options.zohoApplications.length === 0 ? (
            <p className="text-sm text-muted-foreground">No Zoho applications are configured yet (Reference data).</p>
          ) : (
            <MultiCombobox
              id="project-zoho"
              values={values.zohoApplicationIds}
              onChange={(v) => set("zohoApplicationIds", v)}
              options={options.zohoApplications}
              placeholder="Choose applications"
              searchPlaceholder="Search applications…"
              disabled={pending}
            />
          )}
          {err("zohoApplicationIds")}
        </div>
        <div className="space-y-2">
          <Label htmlFor="project-start">Planned start date</Label>
          <Input
            id="project-start"
            type="date"
            value={values.plannedStartDate}
            onChange={(e) => set("plannedStartDate", e.target.value)}
            aria-invalid={!!errors.plannedStartDate}
            disabled={pending}
          />
          {err("plannedStartDate")}
        </div>
        <div className="space-y-2">
          <Label htmlFor="project-deadline">Deadline</Label>
          <Input
            id="project-deadline"
            type="date"
            value={values.deadline}
            min={values.plannedStartDate || undefined}
            onChange={(e) => set("deadline", e.target.value)}
            aria-invalid={!!errors.deadline}
            aria-describedby={errors.deadline ? "deadline-error" : undefined}
            disabled={pending}
          />
          {err("deadline")}
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="project-description">Description</Label>
        <MarkdownEditor
          id="project-description"
          value={values.description}
          onChange={(v) => set("description", v)}
          maxLength={DESCRIPTION_MAX}
          disabled={pending}
          invalid={!!errors.description}
        />
        {err("description")}
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Checkbox
            id="project-visibility"
            checked={values.visibility === "client_visible"}
            onCheckedChange={(v) => set("visibility", v === true ? "client_visible" : "internal")}
            disabled={pending || !props.canManageVisibility}
            aria-describedby="project-visibility-hint"
          />
          <Label htmlFor="project-visibility" className="font-normal">
            Visible to Client
          </Label>
        </div>
        <p id="project-visibility-hint" className="text-xs text-muted-foreground">
          {props.canManageVisibility
            ? "Shows this project in the client portal. Tasks and milestones stay internal until each is made client-visible."
            : "You do not have permission to change client visibility."}
        </p>
        {err("visibility")}
      </div>

      {props.mode === "create" && (
        <>
          <div className="space-y-2">
            <Label htmlFor="project-client-notes">Client-visible notes</Label>
            <p className="text-xs text-muted-foreground">
              Notes that may be shared with the client (for example in the future client portal).
            </p>
            <MarkdownEditor
              id="project-client-notes"
              value={values.clientNotes}
              onChange={(v) => set("clientNotes", v)}
              maxLength={CLIENT_NOTES_MAX}
              rows={5}
              disabled={pending}
            />
            {err("clientNotes")}
          </div>
          {props.notesEdit && (
            <div className="space-y-2">
              <Label htmlFor="project-internal-notes">Internal notes</Label>
              <p className="text-xs text-muted-foreground">Staff only; never shown to clients.</p>
              <MarkdownEditor
                id="project-internal-notes"
                value={values.internalNotes}
                onChange={(v) => set("internalNotes", v)}
                maxLength={INTERNAL_NOTES_MAX}
                rows={5}
                disabled={pending}
              />
              {err("internalNotes")}
            </div>
          )}
        </>
      )}

      {formError && !Object.values(errors).some(Boolean) && (
        <p role="alert" className="text-sm text-destructive">
          {formError}
        </p>
      )}

      <div className="flex gap-2">
        <Button
          type="submit"
          disabled={pending || (props.mode === "create" && (!values.clientId || clientOptions.length === 0))}
        >
          {pending ? "Saving…" : props.mode === "create" ? "Create project" : "Save changes"}
        </Button>
        {props.mode === "edit" ? (
          <Button type="button" variant="outline" disabled={pending} onClick={props.onDone}>
            Cancel
          </Button>
        ) : (
          <Button asChild variant="outline">
            <Link href="/projects">Cancel</Link>
          </Button>
        )}
      </div>
    </form>
  );
}
