"use client";

import { useRef, useState } from "react";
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
import { Textarea } from "@/components/ui/textarea";
import { useServerAction } from "@/features/access/lib/use-server-action";
import type { ActionResult } from "@/server/core/action-result";
import type { LedgerWarning } from "@/server/modules/finance/constants";
import type { LedgerWriteResult } from "@/server/modules/finance/ledger-service";
import { WARNING_LABELS } from "../lib/labels";

/** A button that mounts its dialog while open, so each opening starts fresh. */
export function DialogButton({
  label,
  variant = "outline",
  size = "sm",
  children,
}: {
  label: string;
  variant?: React.ComponentProps<typeof Button>["variant"];
  size?: React.ComponentProps<typeof Button>["size"];
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      {open && children(() => setOpen(false))}
    </>
  );
}

/**
 * A financial form in a dialog. It cannot be closed while a request is
 * running: reopening it would be a new request, and so a possible duplicate.
 */
export function FormDialog({
  title,
  description,
  submitLabel,
  destructive = false,
  disabled = false,
  isPending,
  error,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  description: React.ReactNode;
  submitLabel: string;
  destructive?: boolean;
  disabled?: boolean;
  isPending: boolean;
  error: string | null;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isPending) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!isPending) void onSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          {children}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant={destructive ? "destructive" : "default"}
              disabled={isPending || disabled}
            >
              {isPending ? "Saving…" : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Field({
  id,
  label,
  hint,
  optional,
  wide,
  children,
}: {
  id: string;
  label: string;
  hint?: React.ReactNode;
  optional?: boolean;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={wide ? "space-y-2 sm:col-span-2" : "space-y-2"}>
      <Label htmlFor={id}>
        {label}
        {optional && (
          <span className="font-normal text-muted-foreground">(optional)</span>
        )}
      </Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A decimal typed as text: the server checks it exactly, nothing is rounded. */
export function DecimalField({
  value,
  onChange,
  id,
  ...field
}: Omit<React.ComponentProps<typeof Field>, "children"> & {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field id={id} {...field}>
      <Input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        pattern="\d+(\.\d+)?"
        title="Digits with an optional decimal point"
        maxLength={40}
        required={!field.optional}
        value={value}
        onChange={(e) => onChange(e.target.value.trim())}
      />
    </Field>
  );
}

export function ReasonField({
  id,
  label = "Reason",
  value,
  onChange,
  max,
}: {
  id: string;
  label?: string;
  value: string;
  onChange: (value: string) => void;
  max: number;
}) {
  return (
    <Field id={id} label={label} wide>
      <Textarea
        id={id}
        required
        maxLength={max}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

/** A lost connection as a normal refusal, so the form (and its request id) stays. */
async function reachable<T>(
  call: () => Promise<ActionResult<T>>,
): Promise<ActionResult<T>> {
  try {
    return await call();
  } catch {
    return {
      ok: false,
      code: "NETWORK",
      message:
        "The server did not answer, so the change may or may not be saved. Keep this form open and submit it again: the same change is never recorded twice.",
    };
  }
}

/** useServerAction that also survives a lost connection. */
export function useFinanceAction() {
  const { run, ...rest } = useServerAction();
  return {
    ...rest,
    run: <T,>(call: () => Promise<ActionResult<T>>, success?: string) =>
      run(() => reachable(call), success ? { success } : {}),
  };
}

/** The answer of a write that may ask to confirm warnings first. */
interface Confirmable<W extends string> {
  needsConfirmation: boolean;
  warnings: W[];
  confirmationToken: string | null;
}

/**
 * Submits such a write. One request id per distinct body: sending the same
 * values again (double click, lost answer) replays the first result, changed
 * values are a new request. When the server asks to confirm warnings, the
 * next submit of the same values carries its token; changing anything asks
 * again.
 */
export function useConfirmedSubmit<
  W extends string,
  R extends Confirmable<W>,
>(send: (body: Record<string, unknown>) => Promise<ActionResult<R>>) {
  const { run, isPending, error } = useFinanceAction();
  const request = useRef<{ key: string; id: string } | null>(null);
  const [ask, setAsk] = useState<{
    key: string;
    warnings: W[];
    token: string | null;
  } | null>(null);

  /** The result, or null when nothing was written. */
  async function submit(body: Record<string, unknown>): Promise<R | null> {
    const key = JSON.stringify(body);
    if (request.current?.key !== key) {
      request.current = { key, id: crypto.randomUUID() };
    }
    const requestId = request.current.id;
    const confirmationToken = ask?.key === key ? ask.token : null;
    const res = await run(() =>
      send({ ...body, requestId, confirmationToken }),
    );
    if (!res.ok) return null;
    if (res.data.needsConfirmation) {
      setAsk({
        key,
        warnings: res.data.warnings,
        token: res.data.confirmationToken,
      });
      return null;
    }
    return res.data;
  }

  return { submit, isPending, error, ask };
}

/** A ledger write: `submit` gives the new record's id, or null. */
export function useLedgerSubmit(
  send: (
    body: Record<string, unknown>,
  ) => Promise<ActionResult<LedgerWriteResult>>,
) {
  const { submit, ...rest } = useConfirmedSubmit<
    LedgerWarning,
    LedgerWriteResult
  >(send);
  return {
    ...rest,
    submit: async (body: Record<string, unknown>) =>
      (await submit(body))?.transactionId ?? null,
  };
}

/** Warnings to confirm; shown until the values change. */
export function ConfirmWarnings({
  warnings,
  labels = WARNING_LABELS,
}: {
  warnings: readonly string[];
  labels?: Readonly<Record<string, string>>;
}) {
  return (
    <div
      role="alert"
      className="space-y-1 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm"
    >
      <p className="font-medium">Nothing has been recorded yet.</p>
      <ul className="list-inside list-disc">
        {warnings.map((w) => (
          <li key={w}>{labels[w]}</li>
        ))}
      </ul>
      <p>Check the values, then confirm to record it anyway.</p>
    </div>
  );
}
