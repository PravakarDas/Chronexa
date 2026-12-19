import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/features/access/components/page-header";
import {
  Amount,
  CASH_COLUMNS,
  type Column,
  CostBadge,
  DataTable,
  Notice,
  Pager,
  Problem,
  ScopeNotice,
  SettlementBadge,
} from "@/features/finance/components/figures";
import { type Filter, Filters } from "@/features/finance/components/filters";
import { FinanceNav } from "@/features/finance/components/finance-nav";
import { href, monthLabel } from "@/features/finance/lib/labels";
import {
  type SearchParams,
  attempt,
  readParams,
} from "@/features/finance/lib/params";
import { requireFinanceSection } from "@/features/finance/lib/section";
import { companyToday } from "@/lib/company-time";
import { can } from "@/server/core/authz/authorize";
import { REPORT_MAX_DAYS } from "@/server/modules/finance/constants";
import {
  financeChoices,
  financeLabels,
} from "@/server/modules/finance/options-service";
import {
  cashReport,
  contractReport,
  employeeCostReport,
  projectReport,
  taskReport,
} from "@/server/modules/finance/report-service";
import { REPORT_GROUPS } from "@/server/modules/finance/validation";

export const metadata: Metadata = { title: "Finance reports" };

type CashRow = Awaited<ReturnType<typeof cashReport>>["rows"][number];
type ProjectRow = Awaited<ReturnType<typeof projectReport>>["rows"][number];
type TaskRow = Awaited<ReturnType<typeof taskReport>>["tasks"][number];

const GROUP_LABELS: Record<(typeof REPORT_GROUPS)[number], string> = {
  month: "Month",
  year: "Year",
  project: "Project",
  client: "Client",
  country: "Country",
  marketplace: "Marketplace",
  payment_method: "Payment method",
};
const STATUSES = [
  { value: "open", label: "Open" },
  { value: "on_hold", label: "On hold" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
] as const;

const PROJECT_COLUMNS: Column<ProjectRow>[] = [
  {
    header: "Project",
    cell: (r) => (
      <Link
        href={`/projects/${r.projectId}?tab=finance`}
        className="font-medium hover:underline"
      >
        {r.code} · {r.name}
      </Link>
    ),
  },
  {
    header: "Settlement",
    cell: (r) => <SettlementBadge status={r.settlementStatus} />,
  },
  ...(
    [
      ["Contract value", "contractValue"],
      ["Calculated charges", "amountDue"],
      ["Outstanding (negative: overpaid)", "outstanding"],
    ] as const
  ).map(([header, key]) => ({
    header,
    right: true,
    cell: (r: ProjectRow) =>
      r.billable === false ? (
        "Not billable"
      ) : key === "contractValue" && r.complete && r[key] === null ? (
        <span className="text-muted-foreground">Does not apply</span>
      ) : (
        <Amount
          value={r[key]}
          currency={r.contractCurrency ?? undefined}
          reasons={r.reasons}
        />
      ),
  })),
  ...CASH_COLUMNS.map((c) =>
    c.header === "Cash profit (estimate)" ? { ...c, header: "Cash profit" } : c,
  ),
  {
    header: "Contract less costs (USD, not final)",
    right: true,
    cell: (r) => (
      <Amount
        value={r.contractMinusCostsUsd}
        reasons={[...(r.reasons ?? []), ...(r.costReasons ?? [])]}
      />
    ),
  },
  {
    header: "Costs",
    cell: (r) => (
      <CostBadge complete={r.costsComplete} reasons={r.costReasons} />
    ),
  },
];

const TASK_COLUMNS = (currency: string | null): Column<TaskRow>[] => [
  {
    header: "Task",
    cell: (r) =>
      r.taskId ? (
        <Link
          href={`/tasks/${r.taskId}?tab=finance`}
          className="font-medium hover:underline"
        >
          {r.code} · {r.name}
        </Link>
      ) : (
        "No task, or a task you cannot see"
      ),
  },
  ...(currency
    ? (
        [
          ["Own price", "price"],
          ["Price with subtasks", "subtreePrice"],
        ] as const
      ).map(([header, key]) => ({
        header,
        right: true,
        cell: (r: TaskRow) =>
          r.taskId ? <Amount value={r[key]} currency={currency} /> : "—",
      }))
    : []),
  ...CASH_COLUMNS.slice(0, 6),
  {
    header: "Own developer costs",
    right: true,
    cell: (r) => <Amount value={r.labourCostUsd} reasons={r.costReasons} />,
  },
  {
    header: "Costs with subtasks",
    right: true,
    cell: (r) =>
      r.taskId ? (
        <Amount
          value={r.subtreeLabourCostUsd}
          reasons={r.subtreeCostReasons}
        />
      ) : (
        "—"
      ),
  },
];

export default async function FinanceReportsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const q = readParams(await searchParams);
  const { actor, sections } = await requireFinanceSection("reports");
  const clientsOn = can(actor, "clients.view");
  const reports = [
    { value: "cash", label: "Cash, costs and profit" },
    { value: "projects", label: "Projects" },
    ...(can(actor, "tasks.view") ? [{ value: "tasks", label: "Tasks" }] : []),
    ...(sections.employeeCosts
      ? [{ value: "employees", label: "Employee costs" }]
      : []),
    ...(sections.balances
      ? [{ value: "contracts", label: "Contract values" }]
      : []),
  ];
  // A report the viewer cannot open falls back to the first one.
  const report =
    reports.find((r) => r.value === q.text("report"))?.value ?? "cash";

  const today = companyToday();
  const from = q.date("from") ?? `${today.slice(0, 4)}-01-01`;
  const to = q.date("to") ?? today;
  const page = q.page();
  const requested = {
    project: q.id("project"),
    client: clientsOn ? q.id("client") : undefined,
  };
  // Only records the viewer can see have a name here; others are dropped.
  const names = await financeLabels(actor, {
    projects: [requested.project],
    clients: [requested.client],
  });
  const ref = (id: string | undefined, label: string | undefined) =>
    id && label ? { id, label } : null;
  const project = ref(
    requested.project,
    names.projects[requested.project ?? ""],
  );
  const client = ref(requested.client, names.clients[requested.client ?? ""]);
  const status = q.oneOf(
    "status",
    STATUSES.map((s) => s.value),
  );
  const { marketplaces, paymentMethods, countries } = await financeChoices(
    actor,
    true,
  );
  const country = countries.find((c) => c.value === q.text("country"))?.value;

  const range: Filter[] = [
    { type: "date", name: "from", label: "From", value: from },
    { type: "date", name: "to", label: "To", value: to },
  ];
  const projectFilter = (required = false): Filter => ({
    type: "project",
    name: "project",
    label: "Project",
    value: project,
    required,
  });
  const about: Filter[] = [
    projectFilter(),
    ...(clientsOn
      ? ([
          { type: "client", name: "client", label: "Client", value: client },
          {
            type: "options",
            name: "country",
            label: "Country",
            value: country ?? "",
            options: countries,
          },
        ] satisfies Filter[])
      : []),
    {
      type: "choice",
      name: "status",
      label: "Project status",
      value: status ?? "",
      all: "Any status",
      options: [...STATUSES],
    },
  ];
  const projectFilters = {
    projectId: project?.id,
    clientId: client?.id,
    countryCode: country,
    statusCategory: status,
  };
  const query = {
    report,
    project: project?.id,
    client: client?.id,
    country,
    status,
  };

  let filters: Filter[];
  let body: React.ReactNode;
  switch (report) {
    case "cash": {
      const groups = REPORT_GROUPS.filter(
        (g) => clientsOn || (g !== "client" && g !== "country"),
      );
      const by = q.oneOf("by", groups) ?? "month";
      const marketplace = q.id("marketplace");
      const method = q.id("method");
      const r = await attempt(() =>
        cashReport(actor, {
          groupBy: by,
          from,
          to,
          ...projectFilters,
          marketplaceId: marketplace,
          paymentMethodId: method,
          page,
        }),
      );
      filters = [
        {
          type: "choice",
          name: "by",
          label: "Group by",
          value: by,
          options: groups.map((g) => ({ value: g, label: GROUP_LABELS[g] })),
        },
        ...range,
        ...about,
        {
          type: "options",
          name: "marketplace",
          label: "Marketplace",
          value: marketplace ?? "",
          options: marketplaces,
        },
        {
          type: "options",
          name: "method",
          label: "Payment method",
          value: method ?? "",
          options: paymentMethods,
        },
      ];
      const label = (r: CashRow) =>
        r.label == null
          ? "None"
          : by === "month"
            ? monthLabel(r.label)
            : by === "country"
              ? (countries.find((c) => c.value === r.label)?.label ?? r.label)
              : r.label;
      const link = (p: number) =>
        href("/finance/reports", {
          ...query,
          by,
          from,
          to,
          marketplace,
          method,
          page: p,
        });
      body = r.ok ? (
        <>
          <Notice>
            Payments, refunds and fees count on their own date, costs on the
            work date, all in USD. Profit for a period is an estimate.
            {(by === "marketplace" || by === "payment_method") &&
              " Costs are not divided between marketplaces or payment methods, so no profit is shown."}
          </Notice>
          <ScopeNotice companyWide={r.data.companyWide} />
          <DataTable<CashRow>
            label={`Cash by ${GROUP_LABELS[by].toLowerCase()}`}
            columns={[
              { header: GROUP_LABELS[by], cell: label },
              ...CASH_COLUMNS,
            ]}
            rows={r.data.rows}
            rowKey={(x) => x.key ?? "none"}
            empty="No payments, refunds or recorded time in this period."
            total={
              r.data.totals && { key: null, label: "Total", ...r.data.totals }
            }
          />
          <Pager
            previous={page > 1 ? link(page - 1) : null}
            next={r.data.hasMore ? link(page + 1) : null}
          />
        </>
      ) : (
        <Problem message={r.message} />
      );
      break;
    }
    case "projects": {
      const balance = sections.balances
        ? (q.oneOf("balance", ["outstanding", "overpaid"]) ?? "any")
        : "any";
      const after = q.text("after");
      const r = await attempt(() =>
        projectReport(actor, { ...projectFilters, balance, after }),
      );
      filters = [
        ...(sections.balances
          ? ([
              {
                type: "choice",
                name: "balance",
                label: "Balance",
                value: balance === "any" ? "" : balance,
                all: "Any balance",
                options: [
                  { value: "outstanding", label: "Outstanding" },
                  { value: "overpaid", label: "Overpaid" },
                ],
              },
            ] satisfies Filter[])
          : []),
        ...about,
      ];
      const link = (a: string) =>
        href("/finance/reports", {
          ...query,
          balance: balance === "any" ? null : balance,
          after: a,
        });
      body = r.ok ? (
        <>
          <Notice>
            Whole-life figures. Contract value, charges and outstanding are
            calculated in the contract currency; payments, fees, costs and
            profit are cash in USD.
            {status === "cancelled" &&
              " Cancelled projects keep their balance: nothing is written off automatically."}
          </Notice>
          <ScopeNotice companyWide={r.data.companyWide} />
          {r.data.undetermined && (
            <Notice>
              Some projects on this page are left out because their balance is
              not known, for example without an agreed price.
            </Notice>
          )}
          <DataTable
            label="Project finances"
            columns={PROJECT_COLUMNS}
            rows={r.data.rows}
            rowKey={(x) => x.projectId ?? ""}
            empty={
              r.data.nextAfter
                ? "Nothing matches so far. Choose Next to keep looking."
                : "No projects match."
            }
          />
          <div className="flex justify-between">
            {after ? (
              <Link href={link("")} className="text-sm underline">
                Back to the first page
              </Link>
            ) : (
              <span />
            )}
            <Pager
              previous={null}
              next={r.data.nextAfter ? link(r.data.nextAfter) : null}
            />
          </div>
        </>
      ) : (
        <Problem message={r.message} />
      );
      break;
    }
    case "tasks": {
      filters = [projectFilter(true)];
      if (!project) {
        body = <Notice>Choose a project.</Notice>;
        break;
      }
      const r = await attempt(() =>
        taskReport(actor, { projectId: project.id }),
      );
      if (!r.ok) {
        body = <Problem message={r.message} />;
        break;
      }
      const d = r.data;
      body = (
        <>
          <Notice>
            Each payment and time entry counts for one task, so the own figures
            never overlap. Figures with subtasks repeat them: do not add them
            up.
            {!d.allTasksVisible &&
              " You cannot see every task, so no figures with subtasks are shown."}
          </Notice>
          <DataTable<TaskRow>
            label="Task finances"
            columns={TASK_COLUMNS(d.contractCurrency)}
            rows={[...d.tasks, d.other]}
            rowKey={(x) => x.taskId ?? "other"}
            empty="No tasks."
          />
        </>
      );
      break;
    }
    case "employees": {
      filters = [...range, projectFilter()];
      const r = await attempt(() =>
        employeeCostReport(actor, {
          from,
          to,
          projectId: project?.id,
          page,
        }),
      );
      const link = (p: number) =>
        href("/finance/reports", {
          report,
          from,
          to,
          project: project?.id,
          page: p,
        });
      body = r.ok ? (
        <>
          <ScopeNotice companyWide={r.data.companyWide} />
          <DataTable
            label="Developer costs by employee"
            rows={r.data.rows}
            rowKey={(x) => x.employeeUserId ?? "total"}
            empty="No recorded time in this period."
            total={
              r.data.totals && {
                employeeUserId: "total",
                name: "Total",
                ...r.data.totals,
              }
            }
            columns={[
              { header: "Employee", cell: (x) => x.name },
              {
                header: "Developer costs",
                right: true,
                cell: (x) => (
                  <Amount value={x.labourCostUsd} reasons={x.costReasons} />
                ),
              },
              {
                header: "Status",
                cell: (x) => (
                  <CostBadge
                    complete={x.costsComplete}
                    reasons={x.costReasons}
                  />
                ),
              },
            ]}
          />
          <Pager
            previous={page > 1 ? link(page - 1) : null}
            next={r.data.hasMore ? link(page + 1) : null}
          />
        </>
      ) : (
        <Problem message={r.message} />
      );
      break;
    }
    default: {
      filters = range;
      const r = await attempt(() => contractReport(actor, { from, to }));
      body = r.ok ? (
        <>
          <Notice>
            Contract values or charges in USD at each project&apos;s current
            contract rate. This is neither received cash nor recognised
            revenue. Cancelled and non-billable projects are not included.
          </Notice>
          <ScopeNotice companyWide={r.data.companyWide} />
          <DataTable
            label="Contract values"
            rows={[
              ...r.data.completedByMonth.map((m) => ({
                ...m,
                month: `Completed in ${monthLabel(m.month)}`,
              })),
              { month: "Open and on hold now", ...r.data.openNow },
            ]}
            rowKey={(x) => x.month}
            empty=""
            columns={[
              { header: "Projects", cell: (x) => x.month },
              { header: "Number", right: true, cell: (x) => x.projects },
              {
                header: "Contract value (USD)",
                right: true,
                cell: (x) => (
                  <Amount value={x.contractValueUsd} reasons={x.reasons} />
                ),
              },
            ]}
          />
        </>
      ) : (
        <Problem message={r.message} />
      );
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Finance reports"
        description={`Calculated from the records you can see. Voided records never count. Ranges of up to ${REPORT_MAX_DAYS} days, or ten years by year.`}
      />
      <FinanceNav current="reports" sections={sections} />
      <Filters
        filters={[
          {
            type: "choice",
            name: "report",
            label: "Report",
            value: report,
            options: reports,
          },
          ...filters,
        ]}
      />
      <section
        aria-label={reports.find((r) => r.value === report)?.label}
        className="space-y-4"
      >
        {body}
      </section>
    </div>
  );
}
