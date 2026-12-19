"use client";

// Forms of the Fees, Currencies, Salaries and Costs pages.
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type ComboOption,
  OptionCombobox,
} from "@/features/clients/components/option-combobox";
import { useUrlParams } from "@/features/projects/lib/use-url-params";
import { AsyncCombobox } from "@/features/timesheets/components/async-combobox";
import {
  addSalaryPeriodAction,
  correctSalaryPeriodAction,
  createFeeRuleAction,
  deactivateFeeRuleAction,
  recalculateCostsAction,
  setFinanceCurrencyActiveAction,
  syncCostsAction,
  voidSalaryPeriodAction,
} from "@/server/modules/finance/actions";
import { REASON_MAX } from "@/server/modules/finance/constants";
import { exact } from "../lib/labels";
import { employeeLoad, projectLoad, taskLoad } from "../lib/pickers";
import {
  DecimalField,
  DialogButton,
  Field,
  FormDialog,
  ReasonField,
  useFinanceAction,
} from "./form-dialog";
import type { Ref } from "./ledger-forms";

const codes = (list: readonly string[]): ComboOption[] =>
  list.map((c) => ({ value: c, label: c, active: true }));

export function Choice<T extends string>({
  id,
  label,
  value,
  onChange,
  options,
}: {
  id: string;
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: Record<T, string>;
}) {
  const keys = Object.keys(options) as T[];
  return (
    <Field id={id} label={label}>
      <Select
        value={value}
        onValueChange={(v) => {
          const k = keys.find((x) => x === v);
          if (k) onChange(k);
        }}
      >
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {keys.map((k) => (
            <SelectItem key={k} value={k}>
              {options[k]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

// ---------------------------------------------------------------- fee rules

export interface FeeRuleChoices {
  marketplaces: ComboOption[];
  paymentMethods: ComboOption[];
  currencies: string[];
  tasks: boolean;
  today: string;
}

export function AddFeeRuleButton({ choices }: { choices: FeeRuleChoices }) {
  return (
    <DialogButton label="Add fee rule" variant="default">
      {(close) => <FeeRuleForm choices={choices} onClose={close} />}
    </DialogButton>
  );
}

function FeeRuleForm({
  choices,
  onClose,
}: {
  choices: FeeRuleChoices;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [kind, setKind] = useState<"marketplace" | "processing">("marketplace");
  const [item, setItem] = useState("");
  const [project, setProject] = useState<Ref | null>(null);
  const [task, setTask] = useState<Ref | null>(null);
  const [basis, setBasis] = useState<"gross" | "after_marketplace_fee">(
    "gross",
  );
  const [percent, setPercent] = useState("");
  const [fixed, setFixed] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [from, setFrom] = useState(choices.today);
  const marketplace = kind === "marketplace";
  return (
    <FormDialog
      title="Add fee rule"
      description="Used for payments dated on or after the start date. Recorded payments keep their fees. A rule cannot be edited: deactivate it and add another."
      submitLabel="Add rule"
      disabled={percent === "" && fixed === ""}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            createFeeRuleAction({
              kind,
              marketplaceId: marketplace ? item : null,
              paymentMethodId: marketplace ? null : item,
              projectId: project?.id ?? null,
              taskId: task?.id ?? null,
              basis: marketplace ? "gross" : basis,
              percent,
              fixedAmount: fixed,
              fixedCurrency: fixed === "" ? null : currency,
              effectiveFrom: from,
            }),
          "Fee rule added.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Choice
          id="fee-kind"
          label="Fee"
          value={kind}
          onChange={(k) => {
            setKind(k);
            setItem("");
          }}
          options={{
            marketplace: "Marketplace fee",
            processing: "Processing fee",
          }}
        />
        <Field
          id="fee-item"
          label={marketplace ? "Marketplace" : "Payment method"}
          optional
        >
          <OptionCombobox
            key={kind}
            id="fee-item"
            value={item}
            onChange={setItem}
            options={
              marketplace ? choices.marketplaces : choices.paymentMethods
            }
            placeholder={marketplace ? "Any marketplace" : "Any payment method"}
            clearLabel="Any"
          />
        </Field>
        <Field id="fee-project" label="Project" optional>
          <AsyncCombobox
            id="fee-project"
            value={project?.id ?? ""}
            selectedLabel={project?.label ?? null}
            onChange={(id, label) => {
              setProject(id ? { id, label: label ?? "" } : null);
              setTask(null);
            }}
            load={projectLoad("entry")}
            placeholder="Every project"
            allowClear
            clearLabel="Every project"
          />
        </Field>
        {choices.tasks && (
          <Field id="fee-task" label="Task" optional>
            <AsyncCombobox
              key={project?.id ?? "none"}
              id="fee-task"
              value={task?.id ?? ""}
              selectedLabel={task?.label ?? null}
              onChange={(id, label) =>
                setTask(id ? { id, label: label ?? "" } : null)
              }
              load={taskLoad(project?.id ?? "")}
              placeholder={project ? "Every task" : "Choose a project first"}
              allowClear
              clearLabel="Every task"
              disabled={!project}
            />
          </Field>
        )}
        {!marketplace && (
          <Choice
            id="fee-basis"
            label="Calculated on"
            value={basis}
            onChange={setBasis}
            options={{
              gross: "Gross amount",
              after_marketplace_fee: "Amount after the marketplace fee",
            }}
          />
        )}
        <DecimalField
          id="fee-percent"
          label="Percentage"
          optional
          value={percent}
          onChange={setPercent}
        />
        <DecimalField
          id="fee-fixed"
          label="Fixed amount"
          optional
          value={fixed}
          onChange={setFixed}
        />
        {fixed !== "" && (
          <Field
            id="fee-currency"
            label="Currency of the fixed amount"
            hint="Never converted: for payments in another currency the fee is entered by hand."
          >
            <OptionCombobox
              id="fee-currency"
              value={currency}
              onChange={setCurrency}
              options={codes(choices.currencies)}
              placeholder="Currency"
              allowClear={false}
            />
          </Field>
        )}
        <Field id="fee-from" label="From">
          <Input
            id="fee-from"
            type="date"
            required
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Field>
      </div>
    </FormDialog>
  );
}

export function DeactivateFeeRuleButton({
  id,
  version,
}: {
  id: string;
  version: number;
}) {
  return (
    <DialogButton label="Deactivate">
      {(close) => (
        <DeactivateFeeRuleForm id={id} version={version} onClose={close} />
      )}
    </DialogButton>
  );
}

function DeactivateFeeRuleForm({
  id,
  version,
  onClose,
}: {
  id: string;
  version: number;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  return (
    <FormDialog
      title="Deactivate fee rule"
      description="New payments no longer use this rule. This is final; recorded payments keep their fees."
      submitLabel="Deactivate"
      destructive
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () => deactivateFeeRuleAction({ feeRuleId: id, expectedVersion: version }),
          "Fee rule deactivated.",
        );
        if (res.ok) onClose();
      }}
    />
  );
}

// ---------------------------------------------------------------- currencies

export function CurrencyManager({
  currencies,
}: {
  currencies: { code: string; isActive: boolean; version: number | null }[];
}) {
  const { run, isPending, error } = useFinanceAction();
  const [code, setCode] = useState("");
  const set = (c: (typeof currencies)[number], active: boolean) =>
    run(
      () =>
        setFinanceCurrencyActiveAction({
          code: c.code,
          active,
          expectedVersion: c.version,
        }),
      `${c.code} ${active ? "activated" : "deactivated"}.`,
    );
  const chosen = currencies.find((c) => c.code === code && !c.isActive);
  return (
    <div className="max-w-xl space-y-4">
      <div className="flex items-end gap-2">
        <Field id="currency-add" label="Activate a currency">
          <OptionCombobox
            id="currency-add"
            value={chosen ? code : ""}
            onChange={setCode}
            options={codes(
              currencies.filter((c) => !c.isActive).map((c) => c.code),
            )}
            placeholder="Choose a currency"
            searchPlaceholder="Search currency codes…"
          />
        </Field>
        <Button
          type="button"
          disabled={isPending || !chosen}
          onClick={() => chosen && void set(chosen, true)}
        >
          Activate
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ul className="divide-y rounded-md border" aria-label="Active currencies">
        {currencies
          .filter((c) => c.isActive)
          .map((c) => (
            <li
              key={c.code}
              className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
            >
              <span className="font-medium">{c.code}</span>
              {c.code === "USD" ? (
                <Badge variant="secondary">Reporting currency</Badge>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isPending}
                  aria-label={`Deactivate ${c.code}`}
                  onClick={() => void set(c, false)}
                >
                  Deactivate
                </Button>
              )}
            </li>
          ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------- salaries

/** Chooses the employee whose history the page shows (kept in the URL). */
export function EmployeeChooser({ employee }: { employee: Ref | null }) {
  const { go } = useUrlParams();
  return (
    <div className="max-w-sm">
      <Field id="salary-employee" label="Employee">
        <AsyncCombobox
          id="salary-employee"
          value={employee?.id ?? ""}
          selectedLabel={employee?.label ?? null}
          onChange={(id) => go({ employee: id })}
          load={employeeLoad}
          placeholder="Choose an employee"
          searchPlaceholder="Search employees…"
        />
      </Field>
    </div>
  );
}

export interface SalaryPeriodData {
  id: string;
  version: number;
  effectiveFrom: string;
  monthlySalary: string;
  salaryCurrency: string;
  monthlyMinutes: number;
  salaryUsdRate: string;
}

export function SalaryButton({
  employeeUserId,
  currencies,
  period,
}: {
  employeeUserId: string;
  currencies: string[];
  /** The period to correct; absent adds a new one. */
  period?: SalaryPeriodData;
}) {
  return (
    <DialogButton
      label={period ? "Correct" : "Add salary period"}
      variant={period ? "outline" : "default"}
    >
      {(close) => (
        <SalaryForm
          employeeUserId={employeeUserId}
          currencies={currencies}
          period={period}
          onClose={close}
        />
      )}
    </DialogButton>
  );
}

function SalaryForm({
  employeeUserId,
  currencies,
  period,
  onClose,
}: {
  employeeUserId: string;
  currencies: string[];
  period?: SalaryPeriodData;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [from, setFrom] = useState(period?.effectiveFrom ?? "");
  const [salary, setSalary] = useState(exact(period?.monthlySalary ?? ""));
  const [currency, setCurrency] = useState(period?.salaryCurrency ?? "USD");
  const [rate, setRate] = useState(exact(period?.salaryUsdRate ?? ""));
  const [hours, setHours] = useState(
    period ? String(Math.floor(period.monthlyMinutes / 60)) : "",
  );
  const [minutes, setMinutes] = useState(
    period ? String(period.monthlyMinutes % 60) : "0",
  );
  const [reason, setReason] = useState("");
  const options = codes(currencies);
  if (period && !currencies.includes(period.salaryCurrency)) {
    options.push({
      value: period.salaryCurrency,
      label: period.salaryCurrency,
      active: false,
    });
  }
  return (
    <FormDialog
      title={period ? "Correct salary period" : "Add salary period"}
      description={
        period
          ? "The period is voided (final) and the corrected one is added. Recorded costs change only when you recalculate them."
          : "Applies from this date until the next period. Recorded costs change only when you recalculate them."
      }
      submitLabel={period ? "Void and add correction" : "Add period"}
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const values = {
          effectiveFrom: from,
          monthlySalary: salary,
          salaryCurrency: currency,
          monthlyMinutes: Number(hours) * 60 + Number(minutes),
          salaryUsdRate: currency === "USD" ? "1" : rate,
        };
        const res = await run<{ salaryPeriodId: string }>(
          () =>
            period
              ? correctSalaryPeriodAction({
                  salaryPeriodId: period.id,
                  expectedVersion: period.version,
                  reason,
                  ...values,
                })
              : addSalaryPeriodAction({ employeeUserId, ...values }),
          period ? "Salary period corrected." : "Salary period added.",
        );
        if (res.ok) onClose();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="sal-from" label="From">
          <Input
            id="sal-from"
            type="date"
            required
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Field>
        <Field id="sal-currency" label="Currency">
          <OptionCombobox
            id="sal-currency"
            value={currency}
            onChange={setCurrency}
            options={options}
            placeholder="Currency"
            allowClear={false}
          />
        </Field>
        <DecimalField
          id="sal-amount"
          label="Monthly salary"
          hint="0 means this person's time costs nothing. For an unknown salary, add no period."
          value={salary}
          onChange={setSalary}
        />
        {currency !== "USD" && (
          <DecimalField
            id="sal-rate"
            label="Exchange rate to USD"
            hint={`USD for 1 ${currency}.`}
            value={rate}
            onChange={setRate}
          />
        )}
        <Field id="sal-hours" label="Working hours per month">
          <Input
            id="sal-hours"
            type="number"
            min={0}
            max={744}
            step={1}
            required
            value={hours}
            onChange={(e) => setHours(e.target.value)}
          />
        </Field>
        <Field id="sal-minutes" label="And minutes">
          <Input
            id="sal-minutes"
            type="number"
            min={0}
            max={59}
            step={1}
            required
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
          />
        </Field>
        {period && (
          <ReasonField
            id="sal-reason"
            label="Reason for the correction"
            value={reason}
            onChange={setReason}
            max={REASON_MAX}
          />
        )}
      </div>
    </FormDialog>
  );
}

export function VoidSalaryButton({
  id,
  version,
}: {
  id: string;
  version: number;
}) {
  return (
    <DialogButton label="Void">
      {(close) => <VoidSalaryForm id={id} version={version} onClose={close} />}
    </DialogButton>
  );
}

function VoidSalaryForm({
  id,
  version,
  onClose,
}: {
  id: string;
  version: number;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [reason, setReason] = useState("");
  return (
    <FormDialog
      title="Void salary period"
      description="The earlier period applies again from this date. Without one, new time has no known cost. This is final; recorded costs change only when you recalculate them."
      submitLabel="Void period"
      destructive
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        const res = await run(
          () =>
            voidSalaryPeriodAction({
              salaryPeriodId: id,
              expectedVersion: version,
              reason,
            }),
          "Salary period voided.",
        );
        if (res.ok) onClose();
      }}
    >
      <ReasonField
        id="sal-void-reason"
        value={reason}
        onChange={setReason}
        max={REASON_MAX}
      />
    </FormDialog>
  );
}

// ---------------------------------------------------------------- costs

/**
 * Adds missing cost snapshots of a project or a date range. One request
 * covers a limited number of entries: "Continue" goes on from there, and a
 * failed request keeps what was done and can be sent again.
 */
export function SyncCostsButton({
  range,
  label = "Synchronise costs",
}: {
  range: { projectId: string } | { from: string; to: string };
  label?: string;
}) {
  const key = JSON.stringify(range);
  const { run, isPending, error } = useFinanceAction();
  const [result, setResult] = useState<{
    key: string;
    added: number;
    unknown: number;
    complete: boolean;
    skippedArchived: boolean;
    nextAfter: string | null;
  } | null>(null);
  const r = result?.key === key ? result : null;
  return (
    <div className="space-y-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={isPending}
        onClick={async () => {
          const res = await run(() =>
            syncCostsAction({ ...range, after: r?.nextAfter ?? null }),
          );
          if (!res.ok) return;
          // Continuing adds to the same run; a new run starts from zero.
          const before = r?.nextAfter ? r : null;
          setResult({
            key,
            added: (before?.added ?? 0) + res.data.added,
            unknown: (before?.unknown ?? 0) + res.data.unknown,
            complete: (before?.complete ?? true) && res.data.complete,
            skippedArchived:
              (before?.skippedArchived ?? false) || res.data.skippedArchived,
            nextAfter: res.data.nextAfter,
          });
        }}
      >
        {isPending ? "Synchronising…" : r?.nextAfter ? "Continue" : label}
      </Button>
      <div aria-live="polite" className="space-y-1 text-sm">
        {r && (
          <p>
            {r.added === 0
              ? "No time was missing a cost."
              : `Costs added for ${r.added} time ${r.added === 1 ? "entry" : "entries"}.`}
            {r.unknown > 0 &&
              ` ${r.unknown} of them have no salary period, so their cost is unknown: add the period, then recalculate.`}
            {r.nextAfter && " There is more time to check: choose Continue."}
            {r.skippedArchived &&
              " Archived projects are read-only and were left as they are."}
            {!r.complete &&
              " Some time is outside your access and was not included."}
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function SyncRangeForm({ from, to }: { from: string; to: string }) {
  const [range, setRange] = useState({ from, to });
  return (
    <div className="space-y-3">
      <div className="grid max-w-md gap-3 sm:grid-cols-2">
        <Field id="sync-from" label="Work dates from">
          <Input
            id="sync-from"
            type="date"
            value={range.from}
            onChange={(e) => setRange({ ...range, from: e.target.value })}
          />
        </Field>
        <Field id="sync-to" label="To">
          <Input
            id="sync-to"
            type="date"
            value={range.to}
            onChange={(e) => setRange({ ...range, to: e.target.value })}
          />
        </Field>
      </div>
      <SyncCostsButton range={range} />
    </div>
  );
}

export function RecalculateButton({
  byEmployee,
}: {
  /** Choosing one employee needs salary access. */
  byEmployee: boolean;
}) {
  return (
    <DialogButton label="Recalculate costs…">
      {(close) => <RecalculateForm byEmployee={byEmployee} onClose={close} />}
    </DialogButton>
  );
}

function RecalculateForm({
  byEmployee,
  onClose,
}: {
  byEmployee: boolean;
  onClose: () => void;
}) {
  const { run, isPending, error } = useFinanceAction();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [employee, setEmployee] = useState<Ref | null>(null);
  const [reason, setReason] = useState("");
  const [result, setResult] = useState<string | null>(null);
  return (
    <FormDialog
      title="Recalculate costs"
      description="Replaces the recorded costs of this period with costs from the salary periods active now. Past profit figures can change. The earlier costs stay in the history."
      submitLabel="Recalculate"
      destructive
      isPending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={async () => {
        setResult(null);
        const res = await run(() =>
          recalculateCostsAction({
            from,
            to,
            employeeUserId: employee?.id ?? null,
            reason,
          }),
        );
        if (!res.ok) return;
        const d = res.data;
        setResult(
          [
            d.recalculationId
              ? `Costs recalculated for ${d.changed} time ${d.changed === 1 ? "entry" : "entries"}.`
              : "Nothing had to change.",
            d.skippedArchived
              ? "Archived projects are read-only and were left as they are."
              : "",
            d.complete
              ? ""
              : "Some time is outside your access and was not included.",
          ]
            .filter(Boolean)
            .join(" "),
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="recalc-from" label="Work dates from">
          <Input
            id="recalc-from"
            type="date"
            required
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Field>
        <Field id="recalc-to" label="To">
          <Input
            id="recalc-to"
            type="date"
            required
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </Field>
        {byEmployee && (
          <Field id="recalc-employee" label="Employee" optional>
            <AsyncCombobox
              id="recalc-employee"
              value={employee?.id ?? ""}
              selectedLabel={employee?.label ?? null}
              onChange={(id, label) =>
                setEmployee(id ? { id, label: label ?? "" } : null)
              }
              load={employeeLoad}
              placeholder="Every employee"
              allowClear
              clearLabel="Every employee"
            />
          </Field>
        )}
        <ReasonField
          id="recalc-reason"
          value={reason}
          onChange={setReason}
          max={REASON_MAX}
        />
      </div>
      <p aria-live="polite" className="text-sm">
        {result}
      </p>
    </FormDialog>
  );
}
