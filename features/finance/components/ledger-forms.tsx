"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useCan } from "@/contexts/permissions-context";
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import { AsyncCombobox } from "@/features/timesheets/components/async-combobox";
import { formatAmount } from "@/lib/currency";
import type { ActionResult } from "@/server/core/action-result";
import {
  correctTransactionAction,
  paymentFormContextAction,
  previewFeesAction,
  recordExemptionAction,
  recordPaymentAction,
  recordRefundAction,
  voidTransactionAction,
} from "@/server/modules/finance/actions";
import {
  NOTES_MAX,
  REASON_MAX,
  REFERENCE_MAX,
} from "@/server/modules/finance/constants";
import type { LedgerWriteResult } from "@/server/modules/finance/ledger-service";
import type { PaymentFormContext } from "@/server/modules/finance/options-service";
import { exact } from "../lib/labels";
import { projectLoad, taskLoad } from "../lib/pickers";
import {
  ConfirmWarnings,
  DecimalField,
  DialogButton,
  Field,
  FormDialog,
  ReasonField,
  useFinanceAction,
  useLedgerSubmit,
} from "./form-dialog";

export interface Ref {
  id: string;
  label: string;
}

/** A ledger record as the server sent it to this viewer (masked). */
export interface LedgerRecord {
  id: string;
  version: number;
  kind: "payment" | "refund" | "exemption";
  occurredOn: string;
  currencyCode?: string;
  amount?: string;
  usdRate?: string | null;
  contractCurrency?: string;
  settledAmount?: string;
  marketplaceFee?: string;
  processingFee?: string;
  transactionReference?: string | null;
  notes?: string | null;
  reason?: string | null;
  marketplaceId: string | null;
  paymentMethodId: string | null;
  task: Ref | null;
  taskRestricted: boolean;
  marketplaceLabel: string | null;
  paymentMethodLabel: string | null;
}

const FINAL =
  "Financial records cannot be edited or deleted later: a mistake is corrected by voiding the record.";
const CORRECTION =
  "The original is voided (final) and linked to the new record. Both stay in the history.";

/** The same record as a correction: void + linked replacement, atomically. */
function correction(original: LedgerRecord) {
  return ({
    correctionReason,
    ...replacement
  }: Record<string, unknown>): Promise<ActionResult<LedgerWriteResult>> =>
    correctTransactionAction({
      transactionId: original.id,
      expectedVersion: original.version,
      reason: correctionReason,
      replacement,
    });
}

/** After a correction the page shows a voided record: open its replacement. */
function useDone(onClose: () => void, correcting: boolean) {
  const router = useRouter();
  return (id: string, message: string) => {
    toast.success(message);
    onClose();
    if (correcting) router.push(`/finance/payments/${id}`);
  };
}

/** Reference and notes: shown only to those who may write them. */
function ReferenceFields({
  reference,
  notes,
  setReference,
  setNotes,
  correcting,
}: {
  reference: string;
  notes: string;
  setReference?: (v: string) => void;
  setNotes: (v: string) => void;
  correcting: boolean;
}) {
  if (!useCan()("finance.fields.references.edit")) {
    return correcting ? (
      <p role="note" className="text-sm text-muted-foreground sm:col-span-2">
        You cannot edit references and notes. If the original has any, the
        replacement will not.
      </p>
    ) : null;
  }
  return (
    <>
      {setReference && (
        <Field id="tx-reference" label="Reference" optional wide>
          <Input
            id="tx-reference"
            autoComplete="off"
            maxLength={REFERENCE_MAX}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        </Field>
      )}
      <Field id="tx-notes" label="Internal notes" optional wide>
        <Textarea
          id="tx-notes"
          maxLength={NOTES_MAX}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </Field>
    </>
  );
}

function DateField({
  value,
  onChange,
  min,
  max,
}: {
  value: string;
  onChange: (v: string) => void;
  min?: string;
  max?: string;
}) {
  return (
    <Field id="tx-date" label="Date">
      <Input
        id="tx-date"
        type="date"
        required
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

/** USD is always exactly 1, so the rate is asked for other currencies only. */
function RateField({
  currency,
  value,
  onChange,
}: {
  currency: string;
  value: string;
  onChange: (v: string) => void;
}) {
  if (currency === "USD") return null;
  return (
    <DecimalField
      id="tx-rate"
      label="Exchange rate to USD"
      hint={`USD for 1 ${currency}, on this transaction.`}
      value={value}
      onChange={onChange}
    />
  );
}

// ---------------------------------------------------------------- payments

export function RecordPaymentButton({ project }: { project?: Ref }) {
  return (
    <DialogButton label="Record payment" variant="default">
      {(close) => <PaymentForm project={project ?? null} onClose={close} />}
    </DialogButton>
  );
}

function PaymentForm({
  project: givenProject,
  original,
  onClose,
}: {
  project: Ref | null;
  original?: LedgerRecord;
  onClose: () => void;
}) {
  const [project, setProject] = useState(givenProject);
  const [ctx, setCtx] = useState<
    (PaymentFormContext & { projectId: string }) | null
  >(null);
  const [ctxError, setCtxError] = useState<string | null>(null);
  const [task, setTask] = useState(original?.task ?? null);
  const [date, setDate] = useState(original?.occurredOn ?? "");
  const [currency, setCurrency] = useState(original?.currencyCode ?? "");
  const [amount, setAmount] = useState(exact(original?.amount ?? ""));
  const [rate, setRate] = useState(exact(original?.usdRate ?? ""));
  const [settled, setSettled] = useState(exact(original?.settledAmount ?? ""));
  const [marketplace, setMarketplace] = useState(original?.marketplaceId ?? "");
  const [method, setMethod] = useState(original?.paymentMethodId ?? "");
  const [mFee, setMFee] = useState(exact(original?.marketplaceFee ?? ""));
  const [pFee, setPFee] = useState(exact(original?.processingFee ?? ""));
  const [reference, setReference] = useState(
    original?.transactionReference ?? "",
  );
  const [notes, setNotes] = useState(original?.notes ?? "");
  const [why, setWhy] = useState("");
  const done = useDone(onClose, !!original);
  const { submit, isPending, error, ask } = useLedgerSubmit(
    original ? correction(original) : recordPaymentAction,
  );

  const projectId = project?.id ?? null;
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    void paymentFormContextAction({ projectId }).then(
      (res) => {
        if (!live) return;
        if (!res.ok) {
          setCtxError(res.message);
          return;
        }
        const data = res.data;
        setCtxError(null);
        setCtx({ ...data, projectId });
        setDate((d) => d || data.today);
        setCurrency((c) => c || (data.contractCurrency ?? "USD"));
      },
      () => live && setCtxError("The form could not be loaded. Try again."),
    );
    return () => {
      live = false;
    };
  }, [projectId]);
  const ready = ctx !== null && ctx.projectId === projectId;

  // The credited amount is the amount itself in the contract currency.
  const contract = ready ? ctx.contractCurrency : null;
  const needsSettled = contract === null || contract !== currency;
  const body = {
    projectId,
    taskId: task?.id ?? null,
    occurredOn: date,
    currencyCode: currency,
    amount,
    usdRate: currency === "USD" ? "1" : rate,
    settledAmount: needsSettled && settled !== "" ? settled : null,
    marketplaceId: marketplace || null,
    paymentMethodId: method || null,
    marketplaceFee: mFee === "" ? null : mFee,
    processingFee: pFee === "" ? null : pFee,
    transactionReference: reference || null,
    notes: notes || null,
    ...(original ? { correctionReason: why } : {}),
  };
  const confirming = ask?.key === JSON.stringify(body);

  return (
    <FormDialog
      title={original ? "Correct payment" : "Record payment"}
      description={original ? CORRECTION : `One payment received. ${FINAL}`}
      submitLabel={
        confirming
          ? "Confirm and record"
          : original
            ? "Void and record correction"
            : "Record payment"
      }
      disabled={!ready}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const id = await submit(body);
        if (id) done(id, original ? "Payment corrected." : "Payment recorded.");
      }}
    >
      {!givenProject && (
        <Field id="tx-project" label="Project">
          <AsyncCombobox
            id="tx-project"
            value={project?.id ?? ""}
            selectedLabel={project?.label ?? null}
            onChange={(id, label) => {
              if (id === project?.id) return;
              setProject(id ? { id, label: label ?? "" } : null);
              setTask(null);
              setCurrency("");
            }}
            load={projectLoad("entry")}
            placeholder="Choose a project"
            searchPlaceholder="Search projects…"
          />
        </Field>
      )}
      {ctxError ? (
        <p role="alert" className="text-sm text-destructive">
          {ctxError}
        </p>
      ) : projectId && !ready ? (
        <p aria-live="polite" className="text-sm text-muted-foreground">
          Loading…
        </p>
      ) : null}
      {ready && projectId && (
        <div className="grid gap-4 sm:grid-cols-2">
          <DateField value={date} onChange={setDate} max={ctx.today} />
          <Field id="tx-currency" label="Currency received">
            <OptionCombobox
              id="tx-currency"
              value={currency}
              onChange={setCurrency}
              options={ctx.currencies.map((c) => ({
                value: c,
                label: c,
                active: true,
              }))}
              placeholder="Currency"
              allowClear={false}
            />
          </Field>
          <DecimalField
            id="tx-amount"
            label="Amount received (gross)"
            hint="Before any fee."
            value={amount}
            onChange={setAmount}
          />
          <RateField currency={currency} value={rate} onChange={setRate} />
          {needsSettled && (
            <DecimalField
              id="tx-settled"
              label={`Amount credited${contract ? ` (${contract})` : ""}`}
              hint={
                contract
                  ? "How much this payment settles in the contract currency."
                  : "In the contract currency. Leave empty when the payment is in that currency."
              }
              optional={contract === null}
              value={settled}
              onChange={setSettled}
            />
          )}
          {ctx.tasksAvailable && (
            <Field
              id="tx-task"
              label="Task"
              optional
              hint={
                original?.taskRestricted
                  ? "The original names a task you cannot see. The replacement will not, unless you choose one."
                  : "Only when the whole payment belongs to one task."
              }
            >
              <AsyncCombobox
                key={projectId}
                id="tx-task"
                value={task?.id ?? ""}
                selectedLabel={task?.label ?? null}
                onChange={(id, label) =>
                  setTask(id ? { id, label: label ?? "" } : null)
                }
                load={taskLoad(projectId)}
                placeholder="Whole project"
                searchPlaceholder="Search tasks…"
                allowClear
                clearLabel="Whole project"
              />
            </Field>
          )}
          <Field id="tx-marketplace" label="Marketplace" optional>
            <OptionCombobox
              id="tx-marketplace"
              value={marketplace}
              onChange={setMarketplace}
              options={withCurrent(
                ctx.marketplaces,
                original?.marketplaceId,
                original?.marketplaceLabel,
              )}
              placeholder="None"
            />
          </Field>
          <Field id="tx-method" label="Payment method" optional>
            <OptionCombobox
              id="tx-method"
              value={method}
              onChange={setMethod}
              options={withCurrent(
                ctx.paymentMethods,
                original?.paymentMethodId,
                original?.paymentMethodLabel,
              )}
              placeholder="None"
            />
          </Field>
          <FeeFields
            input={{
              projectId,
              taskId: body.taskId,
              occurredOn: date,
              currencyCode: currency,
              amount,
              marketplaceId: body.marketplaceId,
              paymentMethodId: body.paymentMethodId,
              marketplaceFee: body.marketplaceFee,
            }}
            correcting={!!original}
            mFee={mFee}
            pFee={pFee}
            setMFee={setMFee}
            setPFee={setPFee}
          />
          <ReferenceFields
            reference={reference}
            notes={notes}
            setReference={setReference}
            setNotes={setNotes}
            correcting={!!original}
          />
          {original && (
            <ReasonField
              id="tx-why"
              label="Reason for the correction"
              value={why}
              onChange={setWhy}
              max={REASON_MAX}
            />
          )}
        </div>
      )}
      {confirming && <ConfirmWarnings warnings={ask.warnings} />}
    </FormDialog>
  );
}

/** A marketplace or method that was deactivated since stays visible. */
function withCurrent(
  options: PaymentFormContext["marketplaces"],
  id: string | null | undefined,
  label: string | null | undefined,
) {
  return id && !options.some((o) => o.value === id)
    ? [...options, { value: id, label: label ?? "Unknown", active: false }]
    : options;
}

/** Actual fees, with what the rules give for the values entered so far. */
function FeeFields({
  input,
  correcting,
  mFee,
  pFee,
  setMFee,
  setPFee,
}: {
  input: { currencyCode: string; amount: string } & Record<string, unknown>;
  correcting: boolean;
  mFee: string;
  pFee: string;
  setMFee: (v: string) => void;
  setPFee: (v: string) => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const key = JSON.stringify(input);
  const [rules, setRules] = useState<{ key: string; text: string } | null>(
    null,
  );
  const show = (
    calculated: string | null | undefined,
    ruleId: string | null | undefined,
  ) =>
    calculated
      ? formatAmount(calculated, input.currencyCode)
      : ruleId
        ? "enter it (the rule uses another currency)"
        : "no rule (0)";
  return (
    <>
      <DecimalField
        id="tx-mfee"
        label="Marketplace fee"
        optional
        value={mFee}
        onChange={setMFee}
      />
      <DecimalField
        id="tx-pfee"
        label="Processing fee"
        optional
        value={pFee}
        onChange={setPFee}
      />
      <div className="space-y-2 text-xs text-muted-foreground sm:col-span-2">
        <p>
          {correcting
            ? "These are the recorded fees. Clear a fee to calculate it from the fee rules again."
            : "Enter the actual fees, or leave them empty to use the fee rules."}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isPending || input.amount === ""}
          onClick={async () => {
            const res = await run(() => previewFeesAction(input));
            if (!res.ok) return;
            const r = res.data;
            setRules({
              key,
              text: `By the rules: marketplace ${show(r.marketplaceFeeCalculated, r.marketplaceFeeRuleId)}; processing ${show(r.processingFeeCalculated, r.processingFeeRuleId)}.`,
            });
          }}
        >
          Show fees by the rules
        </Button>
        <p aria-live="polite">{rules?.key === key ? rules.text : ""}</p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- refunds

/**
 * `payment`: the refunded payment, for a new refund. `original`: the refund
 * being corrected (its payment never changes).
 */
function RefundForm({
  payment,
  original,
  today,
  onClose,
}: {
  payment?: LedgerRecord;
  original?: LedgerRecord;
  today: string;
  onClose: () => void;
}) {
  const of = (original ?? payment)!;
  const currency = of.currencyCode ?? "";
  const contract = of.contractCurrency ?? "";
  const [date, setDate] = useState(original?.occurredOn ?? today);
  const [amount, setAmount] = useState(exact(original?.amount ?? ""));
  const [rate, setRate] = useState(exact(original?.usdRate ?? ""));
  const [settled, setSettled] = useState(exact(original?.settledAmount ?? ""));
  const [mFee, setMFee] = useState(exact(original?.marketplaceFee ?? ""));
  const [pFee, setPFee] = useState(exact(original?.processingFee ?? ""));
  const [reference, setReference] = useState(
    original?.transactionReference ?? "",
  );
  const [notes, setNotes] = useState(original?.notes ?? "");
  const [why, setWhy] = useState("");
  const done = useDone(onClose, !!original);
  const { submit, isPending, error } = useLedgerSubmit(
    original ? correction(original) : recordRefundAction,
  );
  return (
    <FormDialog
      title={original ? "Correct refund" : "Record refund"}
      description={
        original
          ? CORRECTION
          : `Money returned to the client, in the payment's currency (${currency}). ${FINAL}`
      }
      submitLabel={original ? "Void and record correction" : "Record refund"}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const id = await submit({
          ...(payment ? { paymentId: payment.id } : {}),
          occurredOn: date,
          amount,
          usdRate: currency === "USD" ? "1" : rate,
          settledAmount: currency === contract ? null : settled,
          marketplaceFeeReturned: mFee === "" ? null : mFee,
          processingFeeReturned: pFee === "" ? null : pFee,
          transactionReference: reference || null,
          notes: notes || null,
          ...(original ? { correctionReason: why } : {}),
        });
        if (id) done(id, original ? "Refund corrected." : "Refund recorded.");
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <DateField
          value={date}
          onChange={setDate}
          min={payment?.occurredOn}
          max={today}
        />
        <DecimalField
          id="tx-amount"
          label={`Amount refunded (${currency})`}
          value={amount}
          onChange={setAmount}
        />
        <RateField currency={currency} value={rate} onChange={setRate} />
        {currency !== contract && (
          <DecimalField
            id="tx-settled"
            label={`Amount debited (${contract})`}
            hint="How much this refund takes back in the contract currency."
            value={settled}
            onChange={setSettled}
          />
        )}
        <DecimalField
          id="tx-mfee"
          label="Marketplace fee returned"
          hint="Empty means none was returned."
          optional
          value={mFee}
          onChange={setMFee}
        />
        <DecimalField
          id="tx-pfee"
          label="Processing fee returned"
          hint="Empty means none was returned."
          optional
          value={pFee}
          onChange={setPFee}
        />
        <ReferenceFields
          reference={reference}
          notes={notes}
          setReference={setReference}
          setNotes={setNotes}
          correcting={!!original}
        />
        {original && (
          <ReasonField
            id="tx-why"
            label="Reason for the correction"
            value={why}
            onChange={setWhy}
            max={REASON_MAX}
          />
        )}
      </div>
    </FormDialog>
  );
}

// ---------------------------------------------------------------- exemptions

export function RecordExemptionButton({
  projectId,
  currency,
  outstanding,
  today,
}: {
  projectId: string;
  currency: string;
  /** The known, complete balance: the most that can be exempted. */
  outstanding: string;
  today: string;
}) {
  return (
    <DialogButton label="Record exemption">
      {(close) => (
        <ExemptionForm
          projectId={projectId}
          currency={currency}
          outstanding={outstanding}
          today={today}
          onClose={close}
        />
      )}
    </DialogButton>
  );
}

function ExemptionForm({
  projectId,
  currency,
  outstanding,
  original,
  today,
  onClose,
}: {
  projectId: string;
  currency: string;
  outstanding?: string;
  original?: LedgerRecord;
  today: string;
  onClose: () => void;
}) {
  const [date, setDate] = useState(original?.occurredOn ?? today);
  const [amount, setAmount] = useState(exact(original?.amount ?? ""));
  const [reason, setReason] = useState(original?.reason ?? "");
  const [notes, setNotes] = useState(original?.notes ?? "");
  const [why, setWhy] = useState("");
  const done = useDone(onClose, !!original);
  const { submit, isPending, error } = useLedgerSubmit(
    original ? correction(original) : recordExemptionAction,
  );
  return (
    <FormDialog
      title={original ? "Correct exemption" : "Record exemption"}
      description={
        original
          ? CORRECTION
          : `Waives part or all of the outstanding balance. The client no longer owes this amount; no money is received. ${FINAL}`
      }
      submitLabel={
        original ? "Void and record correction" : "Waive this amount"
      }
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const id = await submit({
          projectId,
          occurredOn: date,
          amount,
          reason,
          notes: notes || null,
          ...(original ? { correctionReason: why } : {}),
        });
        if (id)
          done(id, original ? "Exemption corrected." : "Exemption recorded.");
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <DateField value={date} onChange={setDate} max={today} />
        <DecimalField
          id="tx-amount"
          label={`Amount waived (${currency})`}
          hint={
            outstanding
              ? `Outstanding: ${formatAmount(outstanding, currency)}.`
              : undefined
          }
          value={amount}
          onChange={setAmount}
        />
        <ReasonField
          id="tx-reason"
          label="Reason for the exemption"
          value={reason}
          onChange={setReason}
          max={REASON_MAX}
        />
        <ReferenceFields
          reference=""
          notes={notes}
          setNotes={setNotes}
          correcting={!!original}
        />
        {original && (
          <ReasonField
            id="tx-why"
            label="Reason for the correction"
            value={why}
            onChange={setWhy}
            max={REASON_MAX}
          />
        )}
      </div>
    </FormDialog>
  );
}

// ---------------------------------------------------------------- void

function VoidForm({
  record,
  onClose,
}: {
  record: LedgerRecord;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [reason, setReason] = useState("");
  return (
    <FormDialog
      title={`Void ${record.kind}`}
      description="Use this for a record that should never have existed. It no longer counts in any figure, cannot be restored, and stays in the history. For money returned to a client, record a refund instead."
      submitLabel={`Void ${record.kind}`}
      destructive
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            voidTransactionAction({
              transactionId: record.id,
              expectedVersion: record.version,
              reason,
            }),
          "Record voided.",
        );
        if (res.ok) onClose();
      }}
    >
      <ReasonField
        id="tx-void-reason"
        value={reason}
        onChange={setReason}
        max={REASON_MAX}
      />
    </FormDialog>
  );
}

/** The operations the server offers for one active record. */
export function TransactionActions({
  record,
  project,
  today,
  canRefund,
  canCorrect,
  canVoid,
}: {
  record: LedgerRecord;
  project: Ref;
  today: string;
  canRefund: boolean;
  canCorrect: boolean;
  canVoid: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {canRefund && (
        <DialogButton label="Record refund" variant="default">
          {(close) => (
            <RefundForm payment={record} today={today} onClose={close} />
          )}
        </DialogButton>
      )}
      {canCorrect && (
        <DialogButton label="Correct">
          {(close) =>
            record.kind === "payment" ? (
              <PaymentForm
                project={project}
                original={record}
                onClose={close}
              />
            ) : record.kind === "refund" ? (
              <RefundForm original={record} today={today} onClose={close} />
            ) : (
              <ExemptionForm
                projectId={project.id}
                currency={record.currencyCode ?? ""}
                original={record}
                today={today}
                onClose={close}
              />
            )
          }
        </DialogButton>
      )}
      {canVoid && (
        <DialogButton label="Void">
          {(close) => <VoidForm record={record} onClose={close} />}
        </DialogButton>
      )}
    </div>
  );
}
