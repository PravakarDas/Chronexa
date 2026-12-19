// Loaders for AsyncCombobox: one page of records the viewer can see.
import { type PickerLoad, toLoad } from "@/features/timesheets/lib/pickers";
import { refLabel } from "@/features/timesheets/lib/labels";
import {
  searchFinanceClientsAction,
  searchFinanceEmployeesAction,
  searchFinanceProjectsAction,
  searchFinanceTasksAction,
} from "@/server/modules/finance/actions";

const option = (r: { id: string; code: string; name: string }) => ({
  value: r.id,
  label: refLabel(r),
});

/** entry: leaves out archived (read-only) projects. */
export const projectLoad = (purpose: "entry" | "filter"): PickerLoad =>
  toLoad(
    (q, page) => searchFinanceProjectsAction({ q, page, purpose }),
    option,
  );

export const taskLoad = (projectId: string): PickerLoad =>
  toLoad((q, page) => searchFinanceTasksAction({ q, page, projectId }), option);

export const clientLoad: PickerLoad = toLoad(
  (q, page) => searchFinanceClientsAction({ q, page }),
  option,
);

export const employeeLoad: PickerLoad = toLoad(
  (q, page) => searchFinanceEmployeesAction({ q, page }),
  (r) => ({
    value: r.userId,
    label: r.name,
    ...(r.active ? {} : { hint: "inactive" }),
  }),
);
