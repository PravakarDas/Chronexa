"use client";

// Dialogs of the Commission rates page.
import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
  type ComboOption,
  OptionCombobox,
} from "@/features/clients/components/option-combobox";
import { Choice } from "@/features/finance/components/admin-forms";
import {
  DecimalField,
  DialogButton,
  Field,
  FormDialog,
  ReasonField,
  useFinanceAction,
} from "@/features/finance/components/form-dialog";
import { toInputAmount } from "@/lib/currency";
import {
  addRateAction,
  correctRateAction,
} from "@/server/modules/tags/actions";
import { REASON_MAX } from "@/server/modules/tags/constants";

const ZERO_HINT = "USD. 0 is a rate: tags can be tagged and earn nothing.";

export function AddRateButtons({
  applications,
  today,
}: {
  /** Inactive ones included: their rate can still be retired. */
  applications: ComboOption[];
  today: string;
}) {
  return (
    <>
      <DialogButton label="Retire a rate">
        {(close) => (
          <RateForm
            retire
            applications={applications}
            today={today}
            onClose={close}
          />
        )}
      </DialogButton>
      <DialogButton label="Add rate" variant="default">
        {(close) => (
          <RateForm
            applications={applications.filter((a) => a.active)}
            today={today}
            onClose={close}
          />
        )}
      </DialogButton>
    </>
  );
}

function RateForm({
  applications,
  today,
  retire = false,
  onClose,
}: {
  applications: ComboOption[];
  today: string;
  retire?: boolean;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [application, setApplication] = useState("");
  const [amount, setAmount] = useState("");
  const [from, setFrom] = useState(today);
  return (
    <FormDialog
      title={retire ? "Retire a rate" : "Add rate"}
      description={
        retire
          ? "From this date the application uses the global default. Retiring the global default leaves applications without a rate of their own: their tags cannot be marked as tagged. Recorded commissions do not change."
          : "Replaces the rate from this date on. Earlier dates keep the earlier rate, and recorded commissions do not change."
      }
      submitLabel={retire ? "Retire" : "Add rate"}
      destructive={retire}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            addRateAction({
              zohoApplicationId: application || null,
              amount: retire ? null : amount,
              effectiveFrom: from,
            }),
          retire ? "Rate retired." : "Rate added.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="rate-application" label="Applies to">
          <OptionCombobox
            id="rate-application"
            value={application}
            onChange={setApplication}
            options={applications}
            placeholder="Global default"
            clearLabel="Global default"
          />
        </Field>
        <Field id="rate-from" label="From">
          <Input
            id="rate-from"
            type="date"
            required
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Field>
        {!retire && (
          <DecimalField
            id="rate-amount"
            label="Commission per tag"
            hint={ZERO_HINT}
            value={amount}
            onChange={setAmount}
          />
        )}
      </div>
    </FormDialog>
  );
}

export interface RateData {
  id: string;
  version: number;
  /** null: a retirement. */
  amount: string | null;
  effectiveFrom: string;
}

export function CorrectRateButton({ rate }: { rate: RateData }) {
  return (
    <DialogButton label="Correct">
      {(close) => <CorrectRateForm rate={rate} onClose={close} />}
    </DialogButton>
  );
}

function CorrectRateForm({
  rate,
  onClose,
}: {
  rate: RateData;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [mode, setMode] = useState<"rate" | "retire" | "void">("rate");
  const [amount, setAmount] = useState(toInputAmount(rate.amount ?? ""));
  const [from, setFrom] = useState(rate.effectiveFrom);
  const [reason, setReason] = useState("");
  return (
    <FormDialog
      title="Correct rate"
      description="For a rate recorded by mistake: it is voided (final), as if it had never existed. Recorded commissions keep their amount until each one is corrected on its tag. For a new rate from a later date, use Add rate."
      submitLabel="Void and save"
      destructive
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            correctRateAction({
              ruleId: rate.id,
              expectedVersion: rate.version,
              reason,
              replacement:
                mode === "void"
                  ? null
                  : {
                      amount: mode === "retire" ? null : amount,
                      effectiveFrom: from,
                    },
            }),
          "Rate corrected.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Choice
          id="fix-mode"
          label="Replace it with"
          value={mode}
          onChange={setMode}
          options={{
            rate: "A corrected rate",
            retire: "A retirement (no rate)",
            void: "Nothing",
          }}
        />
        {mode !== "void" && (
          <Field id="fix-from" label="From">
            <Input
              id="fix-from"
              type="date"
              required
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </Field>
        )}
        {mode === "rate" && (
          <DecimalField
            id="fix-amount"
            label="Commission per tag"
            hint={ZERO_HINT}
            value={amount}
            onChange={setAmount}
          />
        )}
        <ReasonField
          id="fix-reason"
          value={reason}
          onChange={setReason}
          max={REASON_MAX}
        />
      </div>
    </FormDialog>
  );
}
