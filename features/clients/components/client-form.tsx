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
import { Textarea } from "@/components/ui/textarea";
import type { ActionResult } from "@/server/core/action-result";
import { createClientAction, updateClientAction } from "@/server/modules/clients/actions";
import { type ComboOption, OptionCombobox } from "./option-combobox";

export interface ClientFormValues {
  type: "" | "individual" | "company";
  name: string;
  countryCode: string;
  website: string;
  industry: string;
  address: string;
  phone: string;
  preferredChannelId: string;
  marketplaceId: string;
  clientSince: string;
  ownerUserId: string;
  internalNotes: string;
}

interface ContactValues {
  name: string;
  email: string;
  phone: string;
  jobTitle: string;
}

export interface ClientFormOptions {
  countries: ComboOption[];
  marketplaces: ComboOption[];
  channels: ComboOption[];
  /** Null when the actor may not choose an owner. */
  owners: ComboOption[] | null;
}

export interface ClientFieldAccess {
  notesEdit: boolean;
  contactEdit: boolean;
}

type Props =
  | {
      mode: "create";
      options: ClientFormOptions;
      fields: ClientFieldAccess;
      /** clients.manage_contacts: the primary-contact section is offered. */
      canAddContact: boolean;
      /** portal.manage_access (portal module on): the portal can be enabled. */
      canEnablePortal: boolean;
      currentUserId: string;
    }
  | {
      mode: "edit";
      clientId: string;
      version: number;
      initial: Omit<ClientFormValues, "internalNotes">;
      options: ClientFormOptions;
      fields: ClientFieldAccess;
      canChangeOwner: boolean;
      onDone: () => void;
    };

type FieldErrors = Partial<Record<string, string>>;

interface Duplicate {
  id: string;
  code: string;
  name: string;
  status: string;
}

const EMPTY: ClientFormValues = {
  type: "",
  name: "",
  countryCode: "",
  website: "",
  industry: "",
  address: "",
  phone: "",
  preferredChannelId: "",
  marketplaceId: "",
  clientSince: "",
  ownerUserId: "",
  internalNotes: "",
};

const EMPTY_CONTACT: ContactValues = { name: "", email: "", phone: "", jobTitle: "" };

function fieldErrorsOf(res: Extract<ActionResult<unknown>, { ok: false }>): FieldErrors {
  const out: FieldErrors = {};
  const field = res.details?.field as string | undefined;
  if (field) out[field] = res.message;
  for (const i of (res.details?.issues as { path: string; message: string }[] | undefined) ?? []) {
    if (i.path && !out[i.path]) out[i.path] = i.message;
  }
  return out;
}

export function ClientForm(props: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [values, setValues] = useState<ClientFormValues>(
    props.mode === "edit"
      ? { ...props.initial, internalNotes: "" }
      : { ...EMPTY, ownerUserId: props.currentUserId },
  );
  const [withContact, setWithContact] = useState(false);
  const [contact, setContact] = useState<ContactValues>(EMPTY_CONTACT);
  const [enablePortal, setEnablePortal] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [duplicates, setDuplicates] = useState<Duplicate[] | null>(null);

  const { options, fields } = props;
  const canOwner = props.mode === "create" ? options.owners !== null : props.canChangeOwner;
  const contactAllowed = props.mode === "create" && props.canAddContact && fields.contactEdit;

  const set = (k: keyof ClientFormValues) => (v: string) => {
    setValues((s) => ({ ...s, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
    if (k === "name") setDuplicates(null);
  };
  const setC = (k: keyof ContactValues) => (v: string) => {
    setContact((s) => ({ ...s, [k]: v }));
    setErrors((e) => ({ ...e, [`primaryContact.${k}`]: undefined }));
  };

  /** Only fields the actor may edit are sent; the server rejects any other. */
  function payload() {
    const p: Record<string, unknown> = {
      type: values.type || undefined,
      name: values.name,
      countryCode: values.countryCode,
      website: values.website,
      industry: values.industry,
      preferredChannelId: values.preferredChannelId,
      marketplaceId: values.marketplaceId,
      clientSince: values.clientSince,
    };
    if (fields.contactEdit) {
      p.phone = values.phone;
      p.address = values.address;
    }
    if (canOwner && values.ownerUserId) p.ownerUserId = values.ownerUserId;
    if (props.mode === "create" && fields.notesEdit) p.internalNotes = values.internalNotes;
    return p;
  }

  function submit(confirmDuplicate: boolean) {
    setFormError(null);
    startTransition(async () => {
      if (!values.type) {
        setErrors((x) => ({ ...x, type: "Choose individual or company." }));
        return;
      }
      const res =
        props.mode === "create"
          ? await createClientAction({
              ...payload(),
              primaryContact: contactAllowed && withContact ? contact : null,
              enablePortal: contactAllowed && withContact && enablePortal,
              confirmDuplicate,
            })
          : await updateClientAction({
              clientId: props.clientId,
              expectedVersion: props.version,
              ...payload(),
              confirmDuplicate,
            });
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
        const data = res.data as { clientId: string; code: string; portalEmailSent?: boolean };
        toast.success(`Client ${data.code} created.`);
        if (data.portalEmailSent === false)
          toast.warning("The portal activation email could not be sent. Resend it from the client's Portal tab.");
        router.push(`/clients/${data.clientId}`);
        return;
      }
      const data = res.data as { changed: boolean };
      toast.success(data.changed ? "Client updated." : "Nothing changed.");
      props.onDone();
      router.refresh();
    });
  }

  const field = (id: string, label: string, input: React.ReactNode, hint?: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={`client-${id}`}>{label}</Label>
      {input}
      {hint && !errors[id] && <p className="text-xs text-muted-foreground">{hint}</p>}
      {errors[id] && (
        <p id={`client-${id}-error`} role="alert" className="text-xs text-destructive">
          {errors[id]}
        </p>
      )}
    </div>
  );

  const text = (
    id: keyof ClientFormValues,
    opts: { type?: string; max?: number; placeholder?: string; required?: boolean } = {},
  ) => (
    <Input
      id={`client-${id}`}
      type={opts.type ?? "text"}
      value={values[id]}
      onChange={(e) => set(id)(e.target.value)}
      maxLength={opts.max}
      placeholder={opts.placeholder}
      required={opts.required}
      autoComplete="off"
      disabled={pending}
      aria-invalid={!!errors[id]}
      aria-describedby={errors[id] ? `client-${id}-error` : undefined}
    />
  );

  const refSelect = (id: "preferredChannelId" | "marketplaceId", opts: ComboOption[], empty: string) =>
    opts.length === 0 ? (
      <p className="text-sm text-muted-foreground">{empty}</p>
    ) : (
      <Select value={values[id] || "__none"} onValueChange={(v) => set(id)(v === "__none" ? "" : v)} disabled={pending}>
        <SelectTrigger id={`client-${id}`} className="w-full" aria-invalid={!!errors[id]}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__none">None</SelectItem>
          {opts.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
              {!o.active && " (inactive)"}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit(false);
      }}
      className="max-w-3xl space-y-6"
      noValidate
    >
      <fieldset className="space-y-4">
        <legend className="mb-2 text-sm font-medium">Client</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field(
            "type",
            "Type",
            <Select value={values.type} onValueChange={set("type")} disabled={pending}>
              <SelectTrigger id="client-type" className="w-full" aria-invalid={!!errors.type}>
                <SelectValue placeholder="Individual or company" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="company">Company</SelectItem>
                <SelectItem value="individual">Individual</SelectItem>
              </SelectContent>
            </Select>,
          )}
          {field("name", "Name", text("name", { max: 200, required: true }))}
          {field(
            "countryCode",
            "Country",
            <OptionCombobox
              id="client-countryCode"
              value={values.countryCode}
              onChange={set("countryCode")}
              options={options.countries}
              placeholder="Select a country"
              searchPlaceholder="Search countries…"
              invalid={!!errors.countryCode}
              disabled={pending}
            />,
          )}
          {field("website", "Website", text("website", { max: 2048, placeholder: "https://example.com" }))}
          {field("industry", "Industry", text("industry", { max: 100 }))}
          {field("clientSince", "Client since", text("clientSince", { type: "date" }))}
        </div>
      </fieldset>

      <fieldset className="space-y-4">
        <legend className="mb-2 text-sm font-medium">Source and contact preferences</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field(
            "marketplaceId",
            "Source or marketplace",
            refSelect("marketplaceId", options.marketplaces, "No marketplaces configured yet."),
          )}
          {field(
            "preferredChannelId",
            "Preferred contact channel",
            refSelect("preferredChannelId", options.channels, "No contact channels configured yet."),
          )}
          {fields.contactEdit &&
            field(
              "phone",
              "Phone",
              text("phone", { type: "tel", max: 40, placeholder: "+44 20 7946 0958" }),
              "International format with country code.",
            )}
          {canOwner &&
            options.owners &&
            field(
              "ownerUserId",
              "Owner",
              <OptionCombobox
                id="client-ownerUserId"
                value={values.ownerUserId}
                onChange={set("ownerUserId")}
                options={options.owners}
                placeholder="Select an employee"
                searchPlaceholder="Search employees…"
                allowClear={false}
                invalid={!!errors.ownerUserId}
                disabled={pending}
              />,
              "Employees who can see only their own clients see the clients they own.",
            )}
        </div>
        {fields.contactEdit &&
          field(
            "address",
            "Address",
            <Textarea
              id="client-address"
              value={values.address}
              onChange={(e) => set("address")(e.target.value)}
              maxLength={1000}
              rows={3}
              disabled={pending}
              aria-invalid={!!errors.address}
            />,
          )}
      </fieldset>

      {props.mode === "create" && fields.notesEdit && (
        <fieldset className="space-y-4">
          <legend className="mb-2 text-sm font-medium">Internal notes</legend>
          {field(
            "internalNotes",
            "Notes for staff only",
            <Textarea
              id="client-internalNotes"
              value={values.internalNotes}
              onChange={(e) => set("internalNotes")(e.target.value)}
              maxLength={10_000}
              rows={4}
              disabled={pending}
              aria-invalid={!!errors.internalNotes}
            />,
            "Never shown to clients. The audit log records that notes changed, not their text.",
          )}
        </fieldset>
      )}

      {contactAllowed && (
        <fieldset className="space-y-4">
          <legend className="mb-2 text-sm font-medium">Primary contact (optional)</legend>
          <div className="flex items-center gap-2">
            <Checkbox
              id="client-with-contact"
              checked={withContact}
              onCheckedChange={(v) => {
                setWithContact(v === true);
                if (v !== true) setEnablePortal(false);
              }}
              disabled={pending}
            />
            <Label htmlFor="client-with-contact" className="font-normal">
              Add a primary contact now
            </Label>
          </div>
          {withContact && (
            <div className="grid gap-4 sm:grid-cols-2">
              {(
                [
                  ["name", "Contact name", "text", 100],
                  ["jobTitle", "Job title", "text", 100],
                  ["email", "Email", "email", 254],
                  ["phone", "Phone", "tel", 40],
                ] as const
              ).map(([k, label, type, max]) =>
                field(
                  `primaryContact.${k}`,
                  label,
                  <Input
                    id={`client-primaryContact.${k}`}
                    type={type}
                    value={contact[k]}
                    onChange={(e) => setC(k)(e.target.value)}
                    maxLength={max}
                    autoComplete="off"
                    disabled={pending}
                    aria-invalid={!!errors[`primaryContact.${k}`]}
                  />,
                  k === "email" ? "An email address or a phone number is required." : undefined,
                ),
              )}
            </div>
          )}
        </fieldset>
      )}

      {props.mode === "create" && contactAllowed && props.canEnablePortal && (
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-medium">Client portal</legend>
          <div className="flex items-center gap-2">
            <Checkbox
              id="client-enable-portal"
              checked={enablePortal}
              onCheckedChange={(v) => {
                setEnablePortal(v === true);
                if (v === true) setWithContact(true);
              }}
              disabled={pending}
              aria-describedby="client-enable-portal-hint"
            />
            <Label htmlFor="client-enable-portal" className="font-normal">
              Enable Client Portal
            </Label>
          </div>
          <p id="client-enable-portal-hint" className="text-xs text-muted-foreground">
            The primary contact needs an email address. It gets portal access and an email with the portal address.
          </p>
        </fieldset>
      )}

      {duplicates && (
        <Alert role="alert">
          <AlertTitle>Possible duplicate</AlertTitle>
          <AlertDescription>
            <p>A client with this name already exists. Check it is not the same client before continuing.</p>
            <ul className="mt-2 list-disc pl-5">
              {duplicates.map((d) => (
                <li key={d.id}>
                  <Link href={`/clients/${d.id}`} className="underline underline-offset-4" target="_blank">
                    {d.code} · {d.name}
                  </Link>{" "}
                  <span className="text-muted-foreground">({d.status})</span>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex gap-2">
              <Button type="button" size="sm" onClick={() => submit(true)} disabled={pending}>
                {props.mode === "create" ? "Create anyway" : "Save anyway"}
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setDuplicates(null)} disabled={pending}>
                Change the name
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {formError && Object.values(errors).every((v) => !v) && (
        <p role="alert" className="text-sm text-destructive">
          {formError}
        </p>
      )}

      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : props.mode === "create" ? "Create client" : "Save changes"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={() => (props.mode === "create" ? router.push("/clients") : props.onDone())}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
