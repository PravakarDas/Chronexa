"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
  addRatePeriodAction,
  setProjectFinanceSettingsAction,
  setTaskPriceAction,
  voidRatePeriodAction,
} from "@/server/modules/finance/actions";
import { REASON_MAX } from "@/server/modules/finance/constants";
import { exact } from "../lib/labels";
import {
  DecimalField,
  DialogButton,
  Field,
  FormDialog,
  ReasonField,
  useFinanceAction,
} from "./form-dialog";

// ---------------------------------------------------------------- settings

export interface BillingSettings {
  projectId: string;
  /** null = never saved. */
  version: number | null;
  /** YYYY-MM-01 */
  startMonth: string | null;
  endMonth: string | null;
  contractUsdRate: string | null;
  currency: string;
  monthly: boolean;
  /** Reopened since the months were confirmed: saving confirms them. */
  review: boolean;
}

export function BillingSettingsButton({ data }: { data: BillingSettings }) {
  return (
    <DialogButton
      label={data.review ? "Review billing months" : "Edit billing settings"}
      variant={data.review ? "default" : "outline"}
    >
      {(close) => <SettingsForm data={data} onClose={close} />}
    </DialogButton>
  );
}

function SettingsForm({
  data,
  onClose,
}: {
  data: BillingSettings;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [start, setStart] = useState(data.startMonth?.slice(0, 7) ?? "");
  const [end, setEnd] = useState(data.endMonth?.slice(0, 7) ?? "");
  const [rate, setRate] = useState(exact(data.contractUsdRate ?? ""));
  return (
    <FormDialog
      title="Billing settings"
      description={
        data.review
          ? "This project was reopened. Billing still ends at its last closing month. Saving confirms the months below; leave the last month empty to bill up to the current month."
          : "Changes apply to the calculated contract figures now. Recorded payments never change."
      }
      submitLabel={data.review ? "Confirm and save" : "Save"}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            setProjectFinanceSettingsAction({
              projectId: data.projectId,
              expectedVersion: data.version,
              billingStartMonth: start,
              billingEndMonth: end,
              contractUsdRate: rate,
              contractCurrency: data.currency,
            }),
          "Billing settings saved.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {data.monthly && (
          <>
            <MonthField
              id="fs-start"
              label="First billed month"
              value={start}
              onChange={setStart}
            />
            <MonthField
              id="fs-end"
              label="Last billed month"
              value={end}
              onChange={setEnd}
            />
          </>
        )}
        {data.currency !== "USD" && (
          <DecimalField
            id="fs-rate"
            label="Contract rate to USD"
            hint={`USD for 1 ${data.currency}. Values the contract now; payments keep their own rates.`}
            optional
            value={rate}
            onChange={setRate}
          />
        )}
      </div>
    </FormDialog>
  );
}

const MONTH = "\\d{4}-(0[1-9]|1[0-2])";

/** type="month" is plain text in some browsers, so the format is checked too. */
function MonthField({
  id,
  label,
  value,
  onChange,
  required = false,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  required?: boolean;
}) {
  return (
    <Field id={id} label={label} optional={!required}>
      <Input
        id={id}
        type="month"
        pattern={MONTH}
        placeholder="YYYY-MM"
        title="A month, as YYYY-MM"
        required={required}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

// ---------------------------------------------------------------- rate periods

export function AddRateButton({
  projectId,
  kind,
  currency,
}: {
  projectId: string;
  kind: "hourly_rate" | "monthly_amount";
  currency: string;
}) {
  return (
    <DialogButton
      label={kind === "hourly_rate" ? "Add hourly rate" : "Add monthly amount"}
    >
      {(close) => (
        <RateForm
          projectId={projectId}
          kind={kind}
          currency={currency}
          onClose={close}
        />
      )}
    </DialogButton>
  );
}

function RateForm({
  projectId,
  kind,
  currency,
  onClose,
}: {
  projectId: string;
  kind: "hourly_rate" | "monthly_amount";
  currency: string;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [from, setFrom] = useState("");
  const [amount, setAmount] = useState("");
  const hourly = kind === "hourly_rate";
  return (
    <FormDialog
      title={hourly ? "New hourly rate" : "New monthly amount"}
      description="Applies from this date until the next rate. Earlier dates keep their rate; a past date changes the calculated charges from that date on."
      submitLabel="Add"
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            addRatePeriodAction({
              projectId,
              rateKind: kind,
              effectiveFrom: hourly ? from : `${from}-01`,
              amount,
            }),
          "Rate added.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {hourly ? (
          <Field id="rate-from" label="From">
            <Input
              id="rate-from"
              type="date"
              required
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </Field>
        ) : (
          <MonthField
            id="rate-from"
            label="From month"
            value={from}
            onChange={setFrom}
            required
          />
        )}
        <DecimalField
          id="rate-amount"
          label={`${hourly ? "Rate per hour" : "Amount per month"} (${currency})`}
          value={amount}
          onChange={setAmount}
        />
      </div>
    </FormDialog>
  );
}

export function VoidRateButton({
  id,
  version,
  from,
}: {
  id: string;
  version: number;
  from: string;
}) {
  return (
    <DialogButton label="Void">
      {(close) => (
        <VoidRateForm id={id} version={version} from={from} onClose={close} />
      )}
    </DialogButton>
  );
}

function VoidRateForm({
  id,
  version,
  from,
  onClose,
}: {
  id: string;
  version: number;
  from: string;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [reason, setReason] = useState("");
  return (
    <FormDialog
      title="Void rate"
      description={`The rate from ${from} no longer applies, and the earlier rate continues. This is final and changes the calculated charges.`}
      submitLabel="Void rate"
      destructive
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            voidRatePeriodAction({
              ratePeriodId: id,
              expectedVersion: version,
              reason,
            }),
          "Rate voided.",
        );
        if (res.ok) onClose();
      }}
    >
      <ReasonField
        id="rate-reason"
        value={reason}
        onChange={setReason}
        max={REASON_MAX}
      />
    </FormDialog>
  );
}

// ---------------------------------------------------------------- task price

export function TaskPriceButton({
  taskId,
  version,
  price,
  currency,
}: {
  taskId: string;
  version: number | null;
  price: string | null;
  /** The contract currency, when the viewer can see the pricing. */
  currency: string | null;
}) {
  return (
    <DialogButton label={price === null ? "Set price" : "Change price"}>
      {(close) => (
        <TaskPriceForm
          taskId={taskId}
          version={version}
          price={price}
          currency={currency}
          onClose={close}
        />
      )}
    </DialogButton>
  );
}

function TaskPriceForm({
  taskId,
  version,
  price,
  currency,
  onClose,
}: {
  taskId: string;
  version: number | null;
  price: string | null;
  currency: string | null;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [amount, setAmount] = useState(exact(price ?? ""));
  return (
    <FormDialog
      title="Task price"
      description="A price on this task replaces the sum of its subtasks' prices."
      submitLabel="Save price"
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            setTaskPriceAction({
              taskId,
              expectedVersion: version,
              amount: amount === "" ? null : amount,
            }),
          "Task price saved.",
        );
        if (res.ok) onClose();
      }}
    >
      <DecimalField
        id="task-price"
        label={`Price${currency ? ` (${currency})` : " in the contract currency"}`}
        hint="Enter 0 for a task that costs nothing. Empty means the price is not set."
        optional
        value={amount}
        onChange={setAmount}
      />
    </FormDialog>
  );
}
