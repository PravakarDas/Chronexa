"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ActionResult } from "@/server/core/action-result";
import {
  createEmployeeAction,
  updateEmployeeAction,
} from "@/server/modules/employees/actions";

export interface EmployeeFormValues {
  name: string;
  email: string;
  roleId: string;
  jobTitle: string;
  department: string;
  phone: string;
  employeeCode: string;
  startDate: string;
}

const EMPTY: EmployeeFormValues = {
  name: "",
  email: "",
  roleId: "",
  jobTitle: "",
  department: "",
  phone: "",
  employeeCode: "",
  startDate: "",
};

type Props =
  | {
      mode: "create";
      roles: { id: string; name: string; description: string | null }[];
    }
  | {
      mode: "edit";
      employeeUserId: string;
      version: number;
      initial: Omit<EmployeeFormValues, "roleId">;
      /** Only while the invitation is pending. */
      emailEditable: boolean;
      /** The protected account: name and profile only. */
      onDone: () => void;
    };

type FieldErrors = Partial<Record<keyof EmployeeFormValues, string>>;

function fieldErrorsOf(res: Extract<ActionResult<unknown>, { ok: false }>): FieldErrors {
  const out: FieldErrors = {};
  const field = res.details?.field as keyof EmployeeFormValues | undefined;
  if (field) out[field] = res.message;
  for (const i of (res.details?.issues as { path: string; message: string }[] | undefined) ?? []) {
    const key = i.path as keyof EmployeeFormValues;
    if (key && !out[key]) out[key] = i.message;
  }
  return out;
}

export function EmployeeForm(props: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [values, setValues] = useState<EmployeeFormValues>(
    props.mode === "edit" ? { ...props.initial, roleId: "" } : EMPTY,
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const set = (k: keyof EmployeeFormValues) => (v: string) => {
    setValues((s) => ({ ...s, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
  };

  const profile = {
    jobTitle: values.jobTitle,
    department: values.department,
    phone: values.phone,
    employeeCode: values.employeeCode,
    startDate: values.startDate,
  };

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    startTransition(async () => {
      if (props.mode === "create") {
        if (!values.roleId) {
          setErrors((x) => ({ ...x, roleId: "Choose a role." }));
          return;
        }
        const res = await createEmployeeAction({
          name: values.name,
          email: values.email,
          roleId: values.roleId,
          ...profile,
        });
        if (!res.ok) {
          setErrors(fieldErrorsOf(res));
          setFormError(res.message);
          return;
        }
        if (res.data.invitationSent) {
          toast.success("Employee created. Invitation sent.");
        } else {
          toast.warning("Employee created, but the invitation email could not be sent. Use Resend invitation.");
        }
        router.push(`/admin/employees/${res.data.userId}`);
        return;
      }
      const res = await updateEmployeeAction({
        employeeUserId: props.employeeUserId,
        expectedVersion: props.version,
        name: values.name,
        ...(props.emailEditable ? { email: values.email } : {}),
        ...profile,
      });
      if (!res.ok) {
        setErrors(fieldErrorsOf(res));
        setFormError(res.message);
        return;
      }
      if (!res.data.changed) toast.message("Nothing changed.");
      else if (res.data.invitationRevoked)
        toast.success("Saved. The previous invitation link no longer works; send a new invitation.");
      else toast.success("Employee updated.");
      props.onDone();
      router.refresh();
    });
  }

  const field = (
    id: keyof EmployeeFormValues,
    label: string,
    input: React.ReactNode,
    hint?: string,
  ) => (
    <div className="space-y-1.5">
      <Label htmlFor={`emp-${id}`}>{label}</Label>
      {input}
      {hint && !errors[id] && <p className="text-xs text-muted-foreground">{hint}</p>}
      {errors[id] && (
        <p id={`emp-${id}-error`} role="alert" className="text-xs text-destructive">
          {errors[id]}
        </p>
      )}
    </div>
  );

  const text = (
    id: keyof EmployeeFormValues,
    opts: { type?: string; required?: boolean; max?: number; autoComplete?: string; placeholder?: string; disabled?: boolean } = {},
  ) => (
    <Input
      id={`emp-${id}`}
      type={opts.type ?? "text"}
      value={values[id]}
      onChange={(e) => set(id)(e.target.value)}
      required={opts.required}
      maxLength={opts.max}
      autoComplete={opts.autoComplete ?? "off"}
      placeholder={opts.placeholder}
      disabled={opts.disabled || pending}
      aria-invalid={!!errors[id]}
      aria-describedby={errors[id] ? `emp-${id}-error` : undefined}
    />
  );

  const emailEditable = props.mode === "create" || props.emailEditable;

  return (
    <form onSubmit={submit} className="max-w-2xl space-y-6" noValidate>
      <fieldset className="space-y-4">
        <legend className="mb-2 text-sm font-medium">Account</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("name", "Full name", text("name", { required: true, max: 100, autoComplete: "off" }))}
          {field(
            "email",
            "Work email",
            text("email", { type: "email", required: true, max: 254, disabled: !emailEditable }),
            props.mode === "create"
              ? "The invitation is sent here."
              : emailEditable
                ? "Changing it cancels the current invitation link."
                : "Can only be changed while the invitation is pending.",
          )}
        </div>
        {props.mode === "create" &&
          field(
            "roleId",
            "Role",
            props.roles.length === 0 ? (
              <p className="text-sm text-muted-foreground">There are no roles you can assign.</p>
            ) : (
              <Select value={values.roleId} onValueChange={set("roleId")} disabled={pending}>
                <SelectTrigger id="emp-roleId" className="w-full sm:w-80" aria-invalid={!!errors.roleId}>
                  <SelectValue placeholder="Select a role" />
                </SelectTrigger>
                <SelectContent>
                  {props.roles.map((r) => (
                    <SelectItem key={r.id} value={r.id}>
                      {r.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ),
            "Each employee has exactly one role. Only roles within your own permissions are listed.",
          )}
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-2 text-sm font-medium">Professional details (optional)</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("jobTitle", "Job title", text("jobTitle", { max: 100 }))}
          {field("department", "Department", text("department", { max: 100 }))}
          {field(
            "phone",
            "Phone",
            text("phone", { type: "tel", max: 40, placeholder: "+880 1712 345678" }),
            "International format with country code, e.g. +44 20 7946 0958.",
          )}
          {field("employeeCode", "Employee code", text("employeeCode", { max: 40 }))}
          {field("startDate", "Start date", text("startDate", { type: "date" }))}
        </div>
      </fieldset>

      {formError && Object.keys(errors).every((k) => !errors[k as keyof FieldErrors]) && (
        <p role="alert" className="text-sm text-destructive">
          {formError}
        </p>
      )}

      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>
          {pending
            ? "Saving…"
            : props.mode === "create"
              ? "Create and send invitation"
              : "Save changes"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={() => (props.mode === "create" ? router.push("/admin/employees") : props.onDone())}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
