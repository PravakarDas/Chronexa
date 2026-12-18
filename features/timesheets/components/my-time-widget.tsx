import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { DashboardTime } from "@/server/modules/timesheets/report-service";
import { hours } from "../lib/time";
import { CompletenessNotice, EmployeesTable, Stat } from "./report-views";

/**
 * Dashboard: the viewer's time today and this week (Sunday first, company
 * time zone), and the team's week when the server included it (reports
 * permission, scope wider than Own). Billing figures only when sent.
 */
export function MyTimeWidget({ data }: { data: DashboardTime }) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>My time</CardTitle>
        <Button asChild size="sm" variant="outline">
          <Link href="/timesheets">Open timesheets</Link>
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Today" value={hours(data.myToday.durationMinutes)} />
          <Stat label="This week" value={hours(data.myWeek.durationMinutes)} />
          {data.myWeek.billableMinutes !== undefined && (
            <Stat label="Billable this week" value={hours(data.myWeek.billableMinutes)} />
          )}
          {data.myWeek.nonBillableMinutes !== undefined && (
            <Stat label="Non-billable this week" value={hours(data.myWeek.nonBillableMinutes)} />
          )}
        </dl>
        {data.team && (
          <section aria-labelledby="team-time" className="space-y-2">
            <h3 id="team-time" className="text-sm font-medium">
              Team time this week
            </h3>
            <CompletenessNotice complete={data.team.complete} what="the team's totals" />
            <EmployeesTable employees={data.team.employees} total={data.team.total} />
          </section>
        )}
      </CardContent>
    </Card>
  );
}
