import { sql } from "drizzle-orm";
import {
  financeFeeRule,
  financeTransaction,
  projectFinance,
  projectRatePeriod,
  taskPrice,
} from "../../../modules/finance/schema";
import {
  financeOwnProjects,
  financeAssignedProjects,
  financeVisibleProjects,
  financeTaskVisible,
} from "../../../modules/finance/scope-sql";
import { project } from "../../../modules/projects/schema";
import { defineModule } from "../registry";

// Finance & Payment Management (Day 8–9, approved 2026-12-19; decisions
// D1–D27 with corrections, docs/plans/finance.md). Optional module,
// DISABLED by default, depends on Projects (and so on Clients). Task prices
// and task attribution need Tasks enabled; hourly charges and developer
// costs need Timesheets enabled. Disabling Finance never blocks project
// pricing or time tracking. No existing role receives these permissions;
// Super Admin holds them implicitly. Grant them in Administration → Roles.
//
// Record scope (every scoped action), based on the record's project:
//   own      = projects the employee owns;
//   assigned = own, plus projects the employee is currently on the team of;
//   all      = every project;
// and at every scope (All included) the project must be inside the
// employee's projects.view scope (base). Finance never widens Projects.
//
// Field groups (None / Read / Edit). Every value is removed from results,
// filters, sorting, totals, warnings, activity, the audit log and CSV for
// readers without Read; writes need Edit:
//   revenue    — amounts, settled amounts, USD rates and values, contract
//                values, task prices, rate periods, balances (contract
//                values and balances also need Projects pricing Read);
//   fees       — marketplace and processing fees, fee rules, net after fees;
//   costs      — aggregated developer costs, and profit and margin (which
//                are shown only with revenue, fees and costs all readable
//                and complete). Cost Read can reveal an individual's hourly
//                cost on a project with one developer (accepted, D27);
//   salary     — salary periods (amount, currency, monthly minutes, salary
//                USD rate, hourly cost) and whose they are;
//   references — transaction references and internal notes.
export const financeModule = defineModule({
  key: "finance",
  label: "Finance",
  description:
    "Payments, refunds, exemptions, fees, pricing over time, task prices, salaries and developer costs.",
  core: false,
  defaultEnabled: false,
  dependsOn: ["projects"],
  actions: {
    view: {
      label: "View",
      description:
        "See the finance of projects in scope (inside your Projects scope): ledger, balances and settlement status. Values need the field groups.",
      scopes: ["own", "assigned", "all"],
    },
    record_payments: {
      label: "Record payments",
      description:
        "Record payments of projects in scope. Needs Revenue Edit and Fees Edit (References Edit for a reference or notes).",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    record_refunds: {
      label: "Record refunds",
      description:
        "Record refunds of payments in scope, including returned fees. Needs Revenue Edit and Fees Edit.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    correct_transactions: {
      label: "Correct transactions",
      description:
        "Void payments, refunds and exemptions in scope (final, with a reason) and record their corrected replacement.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    manage_exemptions: {
      label: "Manage exemptions",
      description:
        "Waive part or all of an outstanding balance (with a reason). Needs Revenue Edit.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    manage_pricing: {
      label: "Manage pricing",
      description:
        "Change pricing of projects with financial records, dated rate changes, task prices, billing months and the contract USD rate. Needs Revenue Edit (and Projects pricing Edit for pricing changes).",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
    manage_fees: {
      label: "Manage fee rules",
      description:
        "Add and deactivate marketplace and processing fee rules. Needs Fees Edit.",
      requires: ["view"],
    },
    manage_currencies: {
      label: "Manage currencies",
      description:
        "Activate and deactivate currencies for new financial records.",
      requires: ["view"],
    },
    manage_salaries: {
      label: "Manage salaries",
      description:
        "Record, correct and void employee salary periods. Needs Salary Edit and Employees View at the All scope.",
      requires: ["view"],
    },
    recalculate_costs: {
      label: "Recalculate costs",
      description:
        "Synchronise developer costs of recorded time, and re-cost past time with the current salary periods (with a reason and a date range). Needs Costs Edit and Timesheets reports at the All scope.",
      requires: ["view"],
    },
    view_reports: {
      label: "View reports",
      description:
        "Finance reports, limited to projects in scope; company totals only when nothing is hidden.",
      requires: ["view"],
    },
    view_activity: {
      label: "View activity",
      description: "See the history of financial records in scope.",
      scopes: ["own", "assigned", "all"],
      requires: ["view"],
    },
  },
  // Property names are shared by service results and the flat audit
  // payloads of finance events (masking is by top-level property).
  fields: {
    revenue: {
      label: "Revenue and amounts",
      sensitivity: "financial",
      properties: [
        "amount",
        "currencyCode",
        "usdRate",
        "amountUsd",
        "settledAmount",
        "contractCurrency",
        "contractValue",
        "amountDue",
        "settledTotal",
        "refundedTotal",
        "exemptedTotal",
        "outstanding",
        "credit",
        "grossUsd",
        "refundsUsd",
        "netUsd",
        "contractUsdRate",
        "contractValueUsd",
        "fxComparisonUsd",
        "rateAmount",
        "price",
        "subtreePrice",
        "billableMinutes",
      ],
    },
    fees: {
      label: "Fees",
      sensitivity: "financial",
      properties: [
        "marketplaceFee",
        "processingFee",
        "marketplaceFeeCalculated",
        "processingFeeCalculated",
        "marketplaceFeeRuleId",
        "processingFeeRuleId",
        "marketplaceFeeUsd",
        "processingFeeUsd",
        "marketplaceFeesUsd",
        "processingFeesUsd",
        "netAfterFeesUsd",
        "percent",
        "fixedAmount",
        "fixedCurrency",
      ],
    },
    costs: {
      label: "Developer costs and profit",
      sensitivity: "financial",
      properties: [
        "labourCostUsd",
        "costUsd",
        "cashProfitUsd",
        "cashMarginPercent",
        "contractMinusCostsUsd",
        "contractMarginPercent",
        "subtreeLabourCostUsd",
        "snapshotsAdded",
        "snapshotsUnknown",
      ],
    },
    salary: {
      label: "Salary information",
      sensitivity: "personal",
      properties: [
        "employeeUserId",
        "salaryEffectiveFrom",
        "monthlySalary",
        "salaryCurrency",
        "monthlyMinutes",
        "salaryUsdRate",
        "hourlyCostUsd",
      ],
    },
    references: {
      label: "References and notes",
      sensitivity: "internal",
      properties: ["transactionReference", "notes", "reason", "voidReason"],
    },
  },
  scope: {
    own: (subject) => financeOwnProjects(subject.userId),
    assigned: (subject) => financeAssignedProjects(subject.userId),
    base: (subject) =>
      financeVisibleProjects(
        subject.userId,
        subject.grantScope("projects.view"),
      ),
  },
  entityTypes: [
    "finance_transaction",
    "finance_fee_rule",
    "finance_currency",
    "project_finance",
    "project_rate_period",
    "task_price",
    "employee_cost_rate",
    "finance_cost_recalculation",
    "finance_cost_sync",
  ],
  // Global audit log and CSV: records of projects inside the viewer's
  // finance.view scope (the scope conditions are on the unaliased
  // `project` table); task prices also need the task visible; global fee
  // rules for every finance.view holder. Salary, currency, synchronisation
  // and recalculation events have no record scope (audit.view decides);
  // their values are field-group properties, masked for readers without Read.
  auditRecordScope: {
    finance_transaction: {
      action: "view",
      recordIds: (where) =>
        sql`select ${financeTransaction.id}::text from ${financeTransaction} join ${project} on ${project.id} = ${financeTransaction.projectId}${where ? sql` where ${where}` : sql``}`,
    },
    project_finance: {
      action: "view",
      recordIds: (where) =>
        sql`select ${projectFinance.projectId}::text from ${projectFinance} join ${project} on ${project.id} = ${projectFinance.projectId}${where ? sql` where ${where}` : sql``}`,
    },
    project_rate_period: {
      action: "view",
      recordIds: (where) =>
        sql`select ${projectRatePeriod.id}::text from ${projectRatePeriod} join ${project} on ${project.id} = ${projectRatePeriod.projectId}${where ? sql` where ${where}` : sql``}`,
    },
    task_price: {
      action: "view",
      recordIds: (where, subject) =>
        sql`select ${taskPrice.taskId}::text from ${taskPrice} join ${project} on ${project.id} = ${taskPrice.projectId} where ${financeTaskVisible(
          taskPrice.taskId,
          subject,
        )}${where ? sql` and ${where}` : sql``}`,
    },
    finance_fee_rule: {
      action: "view",
      recordIds: (where) =>
        sql`select ${financeFeeRule.id}::text from ${financeFeeRule} left join ${project} on ${project.id} = ${financeFeeRule.projectId}${
          where
            ? sql` where ${financeFeeRule.projectId} is null or (${where})`
            : sql``
        }`,
    },
  },
  // Read-time privacy of finance audit payloads, for every reader:
  // - note and reason text is never returned (never written either);
  // - project, task, client, payment and replacement ids only for readers
  //   who can see that record.
  auditRedaction: {
    finance_transaction: {
      omit: ["notes", "reason", "voidReason"],
      references: {
        projectId: "project",
        clientId: "client",
        taskId: "task",
        refundOfId: "finance_transaction",
        replacedById: "finance_transaction",
        replacesId: "finance_transaction",
      },
    },
    project_finance: { references: { projectId: "project" } },
    project_rate_period: {
      omit: ["voidReason"],
      references: { projectId: "project" },
    },
    task_price: { references: { projectId: "project", taskId: "task" } },
    finance_fee_rule: {
      references: { projectId: "project", taskId: "task" },
    },
    employee_cost_rate: { omit: ["voidReason"] },
    finance_cost_recalculation: { omit: ["reason"] },
    finance_cost_sync: { references: { projectId: "project" } },
  },
});
