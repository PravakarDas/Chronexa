// The payment ledger (FN5): payments, refunds, exemptions, final voids and
// void + replacement corrections, lists and details.
//
// Rules (approved D12–D18 with corrections; docs/plans/finance.md):
// - Every record is immutable. A data-entry error is corrected by a final
//   void (with a reason) plus a linked replacement inserted in the same
//   transaction; a real return of money is a separate refund record.
// - Payments need a billable pricing model (fixed, hourly, task-based,
//   monthly). Refunds and corrections of existing records stay possible for
//   any model (also after a change to free, internal or non-billable).
//   Archived projects and projects of archived clients are read-only.
// - Cross-currency payments carry the amount credited in the contract
//   currency, entered by the user. Outstanding uses those amounts only.
// - Fees are stored amounts (the rule's amount unless corrected before
//   recording); a rule's later change never touches them.
// - Overpayments and duplicate references are warnings the user confirms
//   with an opaque token bound to the project's ledger state: if another
//   record commits first, the confirmation is asked for again.
// - Exemptions waive part (partial) or all (full) of a known, complete
//   outstanding balance, never more, and need a reason.
// - Idempotency: one record per creator and request id; replaying the same
//   request returns the earlier result, a reused id with other input is
//   refused.
// Every write runs under the project's finance lock (repository.ts) in
// READ COMMITTED, never in a savepoint, and rolls back whole on any error
// (the audit entry included).
import "server-only";
import { and, desc, eq, isNull, lte, gte, sql } from "drizzle-orm";
import { type DbExecutor, db } from "@/db";
import { companyToday } from "@/lib/company-time";
import { lockActor, type Actor } from "@/server/core/authz/actor";
import { type Grant, authorize } from "@/server/core/authz/authorize";
import { conflict, notFound, validation } from "@/server/core/authz/errors";
import {
  assertWritableFields,
  canField,
  maskFields,
} from "@/server/core/authz/fields";
import { scopeSubject, scopeWhere } from "@/server/core/authz/scope";
import { writeAudit } from "@/server/core/audit/write";
import {
  issueConfirmationToken,
  stateFingerprint,
  verifyConfirmationToken,
} from "@/server/core/confirmation-token";
import { appRegistry, type Registry } from "@/server/core/registry";
import { auditContext, parseInput } from "@/server/core/service-utils";
import { project } from "../projects/schema";
import { requestHash } from "../timesheets/entry-service";
import { checkMoney, checkUsdRate, compare, minus, total } from "./calc";
import {
  FINANCE_PAGE_SIZE,
  LEDGER_WARNINGS,
  type LedgerWarning,
} from "./constants";
import { isRequestIdConflict, rethrowFinanceError } from "./errors";
import { calculateFees } from "./fee-service";
import {
  BILLABLE_MODELS,
  type FinanceProject,
  type FinanceSettings,
  MODULE,
  STALE_MESSAGE,
  TRANSACTION_NOT_FOUND,
  type TransactionRow,
  activeLedgerIds,
  assertActiveCurrency,
  assertActiveItem,
  findTransactionInScope,
  lockProjectForFinance,
  lockVisibleTask,
  readPricing,
} from "./repository";
import { type FinanceTransactionKind, financeTransaction } from "./schema";
import { financeTaskVisible } from "./scope-sql";
import {
  correctTransactionSchema,
  exemptionSchema,
  idSchema,
  listTransactionsSchema,
  paymentSchema,
  refundSchema,
  voidTransactionSchema,
} from "./validation";
import { amountDueOf, balanceOf } from "./valuation-service";

export const REQUEST_REUSED_MESSAGE =
  "This request was already used with different values. Reload the form and try again.";
export const REQUEST_DONE_MESSAGE = "This request was already completed.";
export const NOT_BILLABLE_MESSAGE =
  "Payments can only be recorded for projects priced as fixed, hourly, task-based or monthly.";
/** Without Projects pricing Read: says nothing about the pricing. */
export const PAYMENT_REFUSED_MESSAGE =
  "A payment cannot be recorded for this project.";
export const HAS_REFUNDS_MESSAGE =
  "This payment has active refunds. Void the refunds first.";
export const EXEMPTION_UNKNOWN_MESSAGE =
  "An exemption needs a known and complete outstanding balance.";
export const EXEMPTION_TOO_LARGE_MESSAGE =
  "An exemption cannot exceed the outstanding balance.";
export const REFUND_TOO_LARGE_MESSAGE =
  "The refund exceeds what can still be refunded for this payment.";

export interface LedgerWriteResult {
  transactionId: string | null;
  version: number | null;
  replayed: boolean;
  /** True when nothing was written: confirm the warnings and resend. */
  needsConfirmation: boolean;
  warnings: LedgerWarning[];
  /** Send back with the same request to confirm the warnings. */
  confirmationToken: string | null;
}

type PaymentInput = ReturnType<typeof paymentSchema.parse>;
type RefundInput = ReturnType<typeof refundSchema.parse>;
type ExemptionInput = ReturnType<typeof exemptionSchema.parse>;
type NewRow = typeof financeTransaction.$inferInsert;

function fieldError(path: string, message: string): never {
  throw validation(message, { issues: [{ path, message }] });
}

function edit(actor: Actor, props: readonly string[], registry: Registry) {
  assertWritableFields(
    actor,
    MODULE,
    Object.fromEntries(props.map((p) => [p, true])),
    registry,
  );
}

function money(raw: string, currency: string, path: string, allowZero = false) {
  const c = checkMoney(raw, currency, allowZero);
  if (!c.ok) fieldError(path, c.message);
  return c.value;
}

function usdRate(raw: string, currency: string) {
  const c = checkUsdRate(raw, currency);
  if (!c.ok) fieldError("usdRate", c.message);
  return c.value;
}

function notFuture(date: string) {
  if (date > companyToday()) {
    fieldError("occurredOn", "A transaction cannot be dated in the future.");
  }
}

/** Fields a write touches, for the field Edit checks. */
function editedProps(kind: FinanceTransactionKind, d: Record<string, unknown>) {
  const props = ["amount"];
  if (kind !== "exemption") props.push("marketplaceFee");
  if (d.transactionReference || d.notes) props.push("transactionReference");
  return props;
}

/** The request without its id and confirmation token (for the hash). */
function strip(d: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(d).filter(
      ([k]) => k !== "requestId" && k !== "confirmationToken",
    ),
  );
}

/** Flat audit payload (field groups mask the values per reader). */
function auditPayload(r: NewRow, clientId: string): Record<string, unknown> {
  return {
    projectId: r.projectId,
    clientId,
    taskId: r.taskId ?? null,
    kind: r.kind,
    occurredOn: r.occurredOn,
    currencyCode: r.currencyCode,
    amount: r.amount,
    usdRate: r.usdRate ?? null,
    contractCurrency: r.contractCurrency,
    settledAmount: r.settledAmount,
    marketplaceId: r.marketplaceId ?? null,
    paymentMethodId: r.paymentMethodId ?? null,
    marketplaceFee: r.marketplaceFee ?? "0",
    processingFee: r.processingFee ?? "0",
    marketplaceFeeCalculated: r.marketplaceFeeCalculated ?? null,
    processingFeeCalculated: r.processingFeeCalculated ?? null,
    marketplaceFeeRuleId: r.marketplaceFeeRuleId ?? null,
    processingFeeRuleId: r.processingFeeRuleId ?? null,
    refundOfId: r.refundOfId ?? null,
    transactionReference: r.transactionReference ?? null,
    // Note and reason text never enter the audit log.
    notesGiven: !!r.notes,
    reasonGiven: !!r.reason,
  };
}

// ---------------------------------------------------------------- replay

async function replay(
  actor: Actor,
  requestId: string,
  hash: string,
  registry: Registry,
): Promise<LedgerWriteResult | null> {
  const [row] = await db
    .select({
      id: financeTransaction.id,
      requestHash: financeTransaction.requestHash,
    })
    .from(financeTransaction)
    .where(
      and(
        eq(financeTransaction.createdBy, actor.userId),
        eq(financeTransaction.clientRequestId, requestId),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (row.requestHash !== hash) throw conflict(REQUEST_REUSED_MESSAGE);
  const view = authorize(actor, "finance.view", registry);
  const visible = await findTransactionInScope(
    db,
    actor,
    view,
    row.id,
    registry,
  );
  if (!visible) throw conflict(REQUEST_DONE_MESSAGE);
  return {
    transactionId: row.id,
    version: visible.version,
    replayed: true,
    needsConfirmation: false,
    warnings: [],
    confirmationToken: null,
  };
}

async function withReplay(
  actor: Actor,
  requestId: string,
  hash: string,
  registry: Registry,
  write: () => Promise<LedgerWriteResult>,
): Promise<LedgerWriteResult> {
  const earlier = await replay(actor, requestId, hash, registry);
  if (earlier) return earlier;
  try {
    return await write();
  } catch (e) {
    if (isRequestIdConflict(e)) {
      const again = await replay(actor, requestId, hash, registry);
      if (again) return again;
    }
    rethrowFinanceError(e);
  }
}

// ---------------------------------------------------------------- warnings

interface Locked {
  me: Actor;
  project: FinanceProject;
  settings: FinanceSettings;
}

/**
 * Duplicate reference: an active payment with the same method and
 * reference INSIDE the actor's finance.view scope (never revealing others).
 */
async function hasDuplicateReference(
  tx: DbExecutor,
  me: Actor,
  reference: string | null,
  paymentMethodId: string | null,
  excludeId: string | null,
  registry: Registry,
): Promise<boolean> {
  if (!reference) return false;
  const view = authorize(me, "finance.view", registry);
  const [r] = await tx
    .select({ id: financeTransaction.id })
    .from(financeTransaction)
    .innerJoin(project, eq(project.id, financeTransaction.projectId))
    .where(
      and(
        eq(financeTransaction.kind, "payment"),
        isNull(financeTransaction.voidedAt),
        paymentMethodId
          ? eq(financeTransaction.paymentMethodId, paymentMethodId)
          : isNull(financeTransaction.paymentMethodId),
        sql`lower(${financeTransaction.transactionReference}) = lower(${reference})`,
        excludeId ? sql`${financeTransaction.id} <> ${excludeId}` : undefined,
        scopeWhere(me, view, registry),
      ),
    )
    .limit(1);
  return !!r;
}

/**
 * Overpayment: settling `settled` more would make the balance negative.
 * Judged only from what the actor can know (a balance they cannot see
 * gives no warning and reveals nothing).
 */
async function wouldOverpay(
  tx: DbExecutor,
  l: Locked,
  settled: string,
  excludeId: string | null,
  registry: Registry,
): Promise<{ over: boolean; due: string | null }> {
  const pricing = await readPricing(tx, l.project.id);
  const due = await amountDueOf(
    tx,
    l.me,
    l.project,
    pricing,
    l.settings,
    registry,
  );
  const bal = await balanceOf(tx, l.project.id, due, excludeId ?? undefined);
  if (bal.outstanding === null) return { over: false, due: null };
  return {
    over: compare(minus(bal.outstanding, settled), "0") < 0,
    due: due.amountDue,
  };
}

/**
 * Returns a "needs confirmation" result when warnings exist and the token
 * does not confirm exactly this request on exactly this ledger state.
 */
async function confirmOrAsk(
  tx: DbExecutor,
  l: Locked,
  hash: string,
  warnings: LedgerWarning[],
  token: string | null,
  due: string | null,
): Promise<LedgerWriteResult | null> {
  if (warnings.length === 0) return null;
  const ids = await activeLedgerIds(tx, l.project.id);
  const binding = {
    purpose: "finance.ledger",
    actorUserId: l.me.userId,
    subjectId: l.project.id,
    subjectVersion: l.settings.version,
    extra: [hash, ...warnings],
    fingerprint: stateFingerprint([
      ...ids.map((id) => `t:${id}`),
      `due:${due ?? "-"}`,
    ]),
  };
  if (verifyConfirmationToken(token, binding)) return null;
  return {
    transactionId: null,
    version: null,
    replayed: false,
    needsConfirmation: true,
    warnings,
    confirmationToken: issueConfirmationToken(binding),
  };
}

// ---------------------------------------------------------------- builders

/** Validates a payment and builds its row (inside the finance lock). */
async function buildPayment(
  tx: DbExecutor,
  l: Locked,
  d: PaymentInput,
  hash: string,
  excludeId: string | null,
  registry: Registry,
): Promise<{ row: NewRow; ask: LedgerWriteResult | null }> {
  const pricing = await readPricing(tx, l.project.id, "share");
  // A correction (excludeId) stays possible after a change to a
  // non-billable model (D18).
  if (
    !pricing ||
    (excludeId === null && !BILLABLE_MODELS.includes(pricing.pricingModel))
  ) {
    throw conflict(
      canField(l.me, "projects", "pricing", "read", registry)
        ? NOT_BILLABLE_MESSAGE
        : PAYMENT_REFUSED_MESSAGE,
    );
  }
  const contract = pricing.currencyCode;
  notFuture(d.occurredOn);
  await assertActiveCurrency(tx, d.currencyCode, "currencyCode");
  const amount = money(d.amount, d.currencyCode, "amount");
  const rate = usdRate(d.usdRate, d.currencyCode);
  let settled: string;
  if (d.currencyCode === contract) {
    if (
      d.settledAmount !== null &&
      compare(money(d.settledAmount, contract, "settledAmount"), amount) !== 0
    ) {
      fieldError(
        "settledAmount",
        "In the contract currency, the credited amount is the amount.",
      );
    }
    settled = amount;
  } else {
    if (d.settledAmount === null) {
      fieldError(
        "settledAmount",
        "Enter the amount credited in the contract currency.",
      );
    }
    settled = money(d.settledAmount, contract, "settledAmount");
  }
  if (d.taskId) {
    authorize(l.me, "tasks.view", registry);
    await lockVisibleTask(tx, l.me, l.project.id, d.taskId, registry);
  }
  if (d.marketplaceId)
    await assertActiveItem(tx, d.marketplaceId, "marketplace", "marketplaceId");
  if (d.paymentMethodId)
    await assertActiveItem(
      tx,
      d.paymentMethodId,
      "payment_method",
      "paymentMethodId",
    );

  const enteredM =
    d.marketplaceFee === null
      ? null
      : money(d.marketplaceFee, d.currencyCode, "marketplaceFee", true);
  const enteredP =
    d.processingFee === null
      ? null
      : money(d.processingFee, d.currencyCode, "processingFee", true);
  const fees = await calculateFees(
    tx,
    {
      projectId: l.project.id,
      taskId: d.taskId,
      occurredOn: d.occurredOn,
      marketplaceId: d.marketplaceId,
      paymentMethodId: d.paymentMethodId,
    },
    amount,
    d.currencyCode,
    enteredM,
  );
  const pick = (
    entered: string | null,
    ruleId: string | null,
    calc: string | null,
    path: string,
  ) => {
    if (entered !== null) return entered;
    if (ruleId !== null && calc === null) {
      fieldError(
        path,
        "Enter this fee: its rule has a fixed part in another currency.",
      );
    }
    return calc ?? "0";
  };
  const mFee = pick(
    enteredM,
    fees.marketplaceFeeRuleId,
    fees.marketplaceFeeCalculated,
    "marketplaceFee",
  );
  const pFee = pick(
    enteredP,
    fees.processingFeeRuleId,
    fees.processingFeeCalculated,
    "processingFee",
  );
  if (compare(total([mFee, pFee]), amount) > 0) {
    fieldError("processingFee", "Fees cannot exceed the amount received.");
  }

  const warnings: LedgerWarning[] = [];
  if (
    await hasDuplicateReference(
      tx,
      l.me,
      d.transactionReference,
      d.paymentMethodId,
      excludeId,
      registry,
    )
  ) {
    warnings.push(LEDGER_WARNINGS.duplicateReference);
  }
  const over = await wouldOverpay(tx, l, settled, excludeId, registry);
  if (over.over) warnings.push(LEDGER_WARNINGS.overpayment);
  const ask = await confirmOrAsk(
    tx,
    l,
    hash,
    warnings,
    d.confirmationToken,
    over.due,
  );

  return {
    ask,
    row: {
      projectId: l.project.id,
      taskId: d.taskId,
      kind: "payment",
      occurredOn: d.occurredOn,
      currencyCode: d.currencyCode,
      amount,
      usdRate: rate,
      contractCurrency: contract,
      settledAmount: settled,
      marketplaceId: d.marketplaceId,
      paymentMethodId: d.paymentMethodId,
      marketplaceFee: mFee,
      marketplaceFeeCalculated: fees.marketplaceFeeCalculated,
      marketplaceFeeRuleId: fees.marketplaceFeeRuleId,
      processingFee: pFee,
      processingFeeCalculated: fees.processingFeeCalculated,
      processingFeeRuleId: fees.processingFeeRuleId,
      transactionReference: d.transactionReference,
      notes: d.notes,
      clientRequestId: d.requestId,
      requestHash: hash,
      createdBy: l.me.userId,
      updatedBy: l.me.userId,
    },
  };
}

/**
 * Validates a refund of `payment` (locked FOR UPDATE by the caller) and
 * builds its row. Limits use the payment's active refunds, except
 * `excludeId` (a refund being corrected); the database checks them again
 * at commit.
 */
async function buildRefund(
  tx: DbExecutor,
  l: Locked,
  payment: TransactionRow,
  d: RefundInput,
  hash: string,
  excludeId: string | null,
): Promise<NewRow> {
  if (payment.kind !== "payment" || payment.voidedAt) {
    throw conflict("Only an active payment can be refunded.");
  }
  notFuture(d.occurredOn);
  if (d.occurredOn < payment.occurredOn) {
    fieldError("occurredOn", "A refund cannot be dated before its payment.");
  }
  const cur = payment.currencyCode;
  const amount = money(d.amount, cur, "amount");
  const rate = usdRate(d.usdRate, cur);
  let settled: string;
  if (cur === payment.contractCurrency) {
    settled = amount;
  } else {
    if (d.settledAmount === null) {
      fieldError(
        "settledAmount",
        "Enter the amount debited in the contract currency.",
      );
    }
    settled = money(d.settledAmount, payment.contractCurrency, "settledAmount");
  }
  const mFee =
    d.marketplaceFeeReturned === null
      ? "0"
      : money(d.marketplaceFeeReturned, cur, "marketplaceFeeReturned", true);
  const pFee =
    d.processingFeeReturned === null
      ? "0"
      : money(d.processingFeeReturned, cur, "processingFeeReturned", true);
  const [s] = await tx
    .select({
      amount: sql<string>`coalesce(sum(${financeTransaction.amount}), 0)::text`,
      settled: sql<string>`coalesce(sum(${financeTransaction.settledAmount}), 0)::text`,
      mfee: sql<string>`coalesce(sum(${financeTransaction.marketplaceFee}), 0)::text`,
      pfee: sql<string>`coalesce(sum(${financeTransaction.processingFee}), 0)::text`,
    })
    .from(financeTransaction)
    .where(
      and(
        eq(financeTransaction.refundOfId, payment.id),
        isNull(financeTransaction.voidedAt),
        excludeId ? sql`${financeTransaction.id} <> ${excludeId}` : undefined,
      ),
    );
  if (
    compare(total([s.amount, amount]), payment.amount) > 0 ||
    compare(total([s.settled, settled]), payment.settledAmount) > 0 ||
    compare(total([s.mfee, mFee]), payment.marketplaceFee) > 0 ||
    compare(total([s.pfee, pFee]), payment.processingFee) > 0
  ) {
    throw conflict(REFUND_TOO_LARGE_MESSAGE);
  }
  return {
    projectId: l.project.id,
    taskId: payment.taskId,
    kind: "refund",
    occurredOn: d.occurredOn,
    currencyCode: cur,
    amount,
    usdRate: rate,
    contractCurrency: payment.contractCurrency,
    settledAmount: settled,
    marketplaceId: payment.marketplaceId,
    paymentMethodId: payment.paymentMethodId,
    marketplaceFee: mFee,
    processingFee: pFee,
    refundOfId: payment.id,
    transactionReference: d.transactionReference,
    notes: d.notes,
    clientRequestId: d.requestId,
    requestHash: hash,
    createdBy: l.me.userId,
    updatedBy: l.me.userId,
  };
}

/** Validates an exemption against the known, complete balance. */
async function buildExemption(
  tx: DbExecutor,
  l: Locked,
  d: ExemptionInput,
  hash: string,
  excludeId: string | null,
  registry: Registry,
): Promise<NewRow> {
  notFuture(d.occurredOn);
  const pricing = await readPricing(tx, l.project.id, "share");
  const due = await amountDueOf(
    tx,
    l.me,
    l.project,
    pricing,
    l.settings,
    registry,
  );
  const bal = await balanceOf(tx, l.project.id, due, excludeId ?? undefined);
  if (!due.billable || bal.outstanding === null || !due.contractCurrency) {
    throw conflict(EXEMPTION_UNKNOWN_MESSAGE);
  }
  const amount = money(d.amount, due.contractCurrency, "amount");
  if (compare(amount, bal.outstanding) > 0)
    throw conflict(EXEMPTION_TOO_LARGE_MESSAGE);
  return {
    projectId: l.project.id,
    kind: "exemption",
    occurredOn: d.occurredOn,
    currencyCode: due.contractCurrency,
    amount,
    usdRate: null,
    contractCurrency: due.contractCurrency,
    settledAmount: amount,
    reason: d.reason,
    notes: d.notes,
    clientRequestId: d.requestId,
    requestHash: hash,
    createdBy: l.me.userId,
    updatedBy: l.me.userId,
  };
}

async function insertRow(
  tx: DbExecutor,
  l: Locked,
  row: NewRow,
  action: string,
  extra: Record<string, unknown> = {},
) {
  const [r] = await tx.insert(financeTransaction).values(row).returning({
    id: financeTransaction.id,
    version: financeTransaction.version,
  });
  await writeAudit(tx, {
    actorUserId: l.me.userId,
    actorType: "employee",
    action,
    entityType: "finance_transaction",
    entityId: r.id,
    after: { ...auditPayload(row, l.project.clientId), ...extra },
    context: auditContext(l.me),
  });
  return r;
}

const written = (r: { id: string; version: number }): LedgerWriteResult => ({
  transactionId: r.id,
  version: r.version,
  replayed: false,
  needsConfirmation: false,
  warnings: [],
  confirmationToken: null,
});

async function lockFor(
  tx: DbExecutor,
  actor: Actor,
  permission: string,
  projectId: string,
  props: readonly string[],
  registry: Registry,
): Promise<{ l: Locked; grant: Grant }> {
  const me = await lockActor(tx, actor, registry);
  const grant = authorize(me, permission, registry);
  edit(me, props, registry);
  const { project: p, settings } = await lockProjectForFinance(
    tx,
    me,
    grant,
    projectId,
    registry,
  );
  return { l: { me, project: p, settings }, grant };
}

/** The project of a transaction in the grant's scope (no lock), else NOT_FOUND. */
async function transactionProject(
  actor: Actor,
  permission: string,
  id: string,
  registry: Registry,
): Promise<TransactionRow> {
  const grant = authorize(actor, permission, registry);
  const t = await findTransactionInScope(db, actor, grant, id, registry);
  if (!t) throw notFound(TRANSACTION_NOT_FOUND);
  return t;
}

// ---------------------------------------------------------------- writes

/** Records a payment (finance.record_payments; revenue and fees Edit). */
export async function recordPayment(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<LedgerWriteResult> {
  authorize(actor, "finance.record_payments", registry);
  const d = parseInput(paymentSchema, input);
  const props = editedProps("payment", d);
  edit(actor, props, registry);
  const hash = requestHash("finance.payment", strip(d));
  return withReplay(actor, d.requestId, hash, registry, () =>
    db.transaction(async (tx) => {
      const { l } = await lockFor(
        tx,
        actor,
        "finance.record_payments",
        d.projectId,
        props,
        registry,
      );
      const { row, ask } = await buildPayment(tx, l, d, hash, null, registry);
      if (ask) return ask;
      return written(await insertRow(tx, l, row, "finance.payment_recorded"));
    }),
  );
}

/** Records a refund of a payment (finance.record_refunds; revenue and fees Edit). */
export async function recordRefund(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<LedgerWriteResult> {
  authorize(actor, "finance.record_refunds", registry);
  const d = parseInput(refundSchema, input);
  const props = editedProps("refund", d);
  edit(actor, props, registry);
  const hash = requestHash("finance.refund", strip(d));
  return withReplay(actor, d.requestId, hash, registry, async () => {
    const first = await transactionProject(
      actor,
      "finance.record_refunds",
      d.paymentId,
      registry,
    );
    return db.transaction(async (tx) => {
      const { l, grant } = await lockFor(
        tx,
        actor,
        "finance.record_refunds",
        first.projectId,
        props,
        registry,
      );
      const payment = await findTransactionInScope(
        tx,
        l.me,
        grant,
        d.paymentId,
        registry,
        "update",
      );
      if (!payment) throw notFound(TRANSACTION_NOT_FOUND);
      const row = await buildRefund(tx, l, payment, d, hash, null);
      return written(await insertRow(tx, l, row, "finance.refund_recorded"));
    });
  });
}

/** Waives part or all of the outstanding balance (finance.manage_exemptions). */
export async function recordExemption(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<LedgerWriteResult> {
  authorize(actor, "finance.manage_exemptions", registry);
  const d = parseInput(exemptionSchema, input);
  const props = editedProps("exemption", d);
  edit(actor, props, registry);
  const hash = requestHash("finance.exemption", strip(d));
  return withReplay(actor, d.requestId, hash, registry, () =>
    db.transaction(async (tx) => {
      const { l } = await lockFor(
        tx,
        actor,
        "finance.manage_exemptions",
        d.projectId,
        props,
        registry,
      );
      const row = await buildExemption(tx, l, d, hash, null, registry);
      return written(await insertRow(tx, l, row, "finance.exemption_recorded"));
    }),
  );
}

/** Voids a payment, refund or exemption (final, with a reason). */
export async function voidTransaction(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<{ version: number }> {
  authorize(actor, "finance.correct_transactions", registry);
  edit(actor, ["amount"], registry);
  const d = parseInput(voidTransactionSchema, input);
  const first = await transactionProject(
    actor,
    "finance.correct_transactions",
    d.transactionId,
    registry,
  );
  try {
    return await db.transaction(async (tx) => {
      const { l, grant } = await lockFor(
        tx,
        actor,
        "finance.correct_transactions",
        first.projectId,
        ["amount"],
        registry,
      );
      const t = await lockOriginal(
        tx,
        l,
        grant,
        d.transactionId,
        d.expectedVersion,
        registry,
      );
      const version = await voidRow(tx, l, t, d.reason, null);
      return { version };
    });
  } catch (e) {
    rethrowFinanceError(e);
  }
}

async function lockOriginal(
  tx: DbExecutor,
  l: Locked,
  grant: Grant,
  id: string,
  expectedVersion: number,
  registry: Registry,
): Promise<TransactionRow> {
  const t = await findTransactionInScope(
    tx,
    l.me,
    grant,
    id,
    registry,
    "update",
  );
  if (!t) throw notFound(TRANSACTION_NOT_FOUND);
  if (t.version !== expectedVersion) throw conflict(STALE_MESSAGE);
  if (t.voidedAt)
    throw conflict("This record is voided and cannot be changed.");
  if (t.kind === "payment") {
    const [r] = await tx
      .select({ id: financeTransaction.id })
      .from(financeTransaction)
      .where(
        and(
          eq(financeTransaction.refundOfId, t.id),
          isNull(financeTransaction.voidedAt),
        ),
      )
      .limit(1);
    if (r) throw conflict(HAS_REFUNDS_MESSAGE);
  }
  return t;
}

async function voidRow(
  tx: DbExecutor,
  l: Locked,
  t: TransactionRow,
  reason: string,
  replacedById: string | null,
): Promise<number> {
  const version = t.version + 1;
  await tx
    .update(financeTransaction)
    .set({
      voidedAt: new Date(),
      voidedBy: l.me.userId,
      voidReason: reason,
      replacedById,
      version,
      updatedBy: l.me.userId,
      updatedAt: new Date(),
    })
    .where(eq(financeTransaction.id, t.id));
  await writeAudit(tx, {
    actorUserId: l.me.userId,
    actorType: "employee",
    action: "finance.transaction_voided",
    entityType: "finance_transaction",
    entityId: t.id,
    before: {
      projectId: t.projectId,
      clientId: l.project.clientId,
      kind: t.kind,
      voided: false,
    },
    after: {
      projectId: t.projectId,
      clientId: l.project.clientId,
      kind: t.kind,
      voided: true,
      reasonGiven: true,
      replacedById,
    },
    context: auditContext(l.me),
  });
  return version;
}

const KIND_PERMISSION: Readonly<Record<FinanceTransactionKind, string>> = {
  payment: "finance.record_payments",
  refund: "finance.record_refunds",
  exemption: "finance.manage_exemptions",
};

/**
 * Corrects a record: inserts the replacement (same kind and project; a
 * refund of the same payment) and voids the original with a link to it,
 * in one transaction. Needs finance.correct_transactions and the kind's
 * own permission. The replacement passes every rule of a new record; the
 * original is left out of the limits and the balance it is checked
 * against. On any failure nothing changes.
 */
export async function correctTransaction(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
): Promise<LedgerWriteResult> {
  authorize(actor, "finance.correct_transactions", registry);
  const d = parseInput(correctTransactionSchema, input);
  const original = await transactionProject(
    actor,
    "finance.correct_transactions",
    d.transactionId,
    registry,
  );
  const kindPermission = KIND_PERMISSION[original.kind];
  authorize(actor, kindPermission, registry);
  const replacement =
    original.kind === "payment"
      ? parseInput(paymentSchema, {
          ...d.replacement,
          projectId: original.projectId,
        })
      : original.kind === "refund"
        ? parseInput(refundSchema, {
            ...d.replacement,
            paymentId: original.refundOfId,
          })
        : parseInput(exemptionSchema, {
            ...d.replacement,
            projectId: original.projectId,
          });
  const props = editedProps(original.kind, replacement);
  edit(actor, props, registry);
  const hash = requestHash("finance.correct", {
    transactionId: d.transactionId,
    expectedVersion: d.expectedVersion,
    reason: d.reason,
    replacement: strip(replacement),
  });
  return withReplay(actor, replacement.requestId, hash, registry, () =>
    db.transaction(async (tx) => {
      const { l, grant } = await lockFor(
        tx,
        actor,
        "finance.correct_transactions",
        original.projectId,
        props,
        registry,
      );
      authorize(l.me, kindPermission, registry);
      if (original.kind === "refund") {
        // Lock order: the payment before the refund being corrected.
        const payment = await findTransactionInScope(
          tx,
          l.me,
          grant,
          original.refundOfId!,
          registry,
          "update",
        );
        if (!payment) throw notFound(TRANSACTION_NOT_FOUND);
        const t = await lockOriginal(
          tx,
          l,
          grant,
          d.transactionId,
          d.expectedVersion,
          registry,
        );
        const row = await buildRefund(
          tx,
          l,
          payment,
          replacement as RefundInput,
          hash,
          t.id,
        );
        const r = await insertRow(tx, l, row, "finance.refund_recorded", {
          replacesId: t.id,
        });
        await voidRow(tx, l, t, d.reason, r.id);
        return written(r);
      }
      const t = await lockOriginal(
        tx,
        l,
        grant,
        d.transactionId,
        d.expectedVersion,
        registry,
      );
      let row: NewRow;
      if (t.kind === "payment") {
        const built = await buildPayment(
          tx,
          l,
          replacement as PaymentInput,
          hash,
          t.id,
          registry,
        );
        if (built.ask) return built.ask;
        row = built.row;
      } else {
        row = await buildExemption(
          tx,
          l,
          replacement as ExemptionInput,
          hash,
          t.id,
          registry,
        );
      }
      const r = await insertRow(tx, l, row, `finance.${t.kind}_recorded`, {
        replacesId: t.id,
      });
      await voidRow(tx, l, t, d.reason, r.id);
      return written(r);
    }),
  );
}

// ---------------------------------------------------------------- reads

function rowView(t: TransactionRow, taskVisible: boolean) {
  return {
    id: t.id,
    projectId: t.projectId,
    taskId: taskVisible ? t.taskId : null,
    taskRestricted: t.taskId !== null && !taskVisible,
    kind: t.kind,
    occurredOn: t.occurredOn,
    currencyCode: t.currencyCode,
    amount: t.amount,
    usdRate: t.usdRate,
    amountUsd: t.amountUsd,
    contractCurrency: t.contractCurrency,
    settledAmount: t.settledAmount,
    marketplaceId: t.marketplaceId,
    paymentMethodId: t.paymentMethodId,
    marketplaceFee: t.marketplaceFee,
    processingFee: t.processingFee,
    marketplaceFeeCalculated: t.marketplaceFeeCalculated,
    processingFeeCalculated: t.processingFeeCalculated,
    marketplaceFeeRuleId: t.marketplaceFeeRuleId,
    processingFeeRuleId: t.processingFeeRuleId,
    marketplaceFeeUsd: t.marketplaceFeeUsd,
    processingFeeUsd: t.processingFeeUsd,
    refundOfId: t.refundOfId,
    transactionReference: t.transactionReference,
    notes: t.notes,
    reason: t.reason,
    voided: t.voidedAt !== null,
    voidedAt: t.voidedAt,
    voidReason: t.voidReason,
    replacedById: t.replacedById,
    version: t.version,
    createdAt: t.createdAt,
  };
}

/**
 * Ledger rows in the actor's finance.view scope, newest first, 50 a page.
 * Filters use no protected values; no total count (`hasMore` only).
 */
export async function listTransactions(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.view", registry);
  const f = parseInput(listTransactionsSchema, input ?? {});
  const subject = scopeSubject(actor, registry);
  const rows = await db
    .select({
      t: financeTransaction,
      taskVisible: sql<boolean>`${financeTaskVisible(financeTransaction.taskId, subject)}`,
    })
    .from(financeTransaction)
    .innerJoin(project, eq(project.id, financeTransaction.projectId))
    .where(
      and(
        scopeWhere(actor, grant, registry),
        f.projectId ? eq(financeTransaction.projectId, f.projectId) : undefined,
        f.kind ? eq(financeTransaction.kind, f.kind) : undefined,
        f.from ? gte(financeTransaction.occurredOn, f.from) : undefined,
        f.to ? lte(financeTransaction.occurredOn, f.to) : undefined,
        f.marketplaceId
          ? eq(financeTransaction.marketplaceId, f.marketplaceId)
          : undefined,
        f.paymentMethodId
          ? eq(financeTransaction.paymentMethodId, f.paymentMethodId)
          : undefined,
        f.includeVoided ? undefined : isNull(financeTransaction.voidedAt),
      ),
    )
    .orderBy(
      desc(financeTransaction.occurredOn),
      desc(financeTransaction.createdAt),
      desc(financeTransaction.id),
    )
    .limit(FINANCE_PAGE_SIZE + 1)
    .offset((f.page - 1) * FINANCE_PAGE_SIZE);
  return {
    rows: rows
      .slice(0, FINANCE_PAGE_SIZE)
      .map(({ t, taskVisible }) =>
        maskFields(actor, MODULE, rowView(t, taskVisible), registry),
      ),
    hasMore: rows.length > FINANCE_PAGE_SIZE,
  };
}

/** One record with its refunds and correction (scope as listTransactions). */
export async function getTransaction(
  actor: Actor,
  input: unknown,
  registry: Registry = appRegistry,
) {
  const grant = authorize(actor, "finance.view", registry);
  const id = parseInput(
    idSchema,
    (input as { transactionId?: unknown })?.transactionId,
  );
  const subject = scopeSubject(actor, registry);
  const rows = await db
    .select({
      t: financeTransaction,
      taskVisible: sql<boolean>`${financeTaskVisible(financeTransaction.taskId, subject)}`,
    })
    .from(financeTransaction)
    .innerJoin(project, eq(project.id, financeTransaction.projectId))
    .where(
      and(
        scopeWhere(actor, grant, registry),
        sql`(${financeTransaction.id} = ${id} or ${financeTransaction.refundOfId} = ${id} or ${financeTransaction.replacedById} = ${id})`,
      ),
    )
    .orderBy(financeTransaction.occurredOn, financeTransaction.createdAt);
  const main = rows.find((r) => r.t.id === id);
  if (!main) throw notFound(TRANSACTION_NOT_FOUND);
  return {
    transaction: maskFields(
      actor,
      MODULE,
      rowView(main.t, main.taskVisible),
      registry,
    ),
    /** The voided record this one corrects. */
    replacesId: rows.find((r) => r.t.replacedById === id)?.t.id ?? null,
    refunds: rows
      .filter((r) => r.t.refundOfId === id)
      .map((r) =>
        maskFields(actor, MODULE, rowView(r.t, r.taskVisible), registry),
      ),
  };
}
