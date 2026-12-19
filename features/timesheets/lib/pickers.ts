// Loaders for AsyncCombobox: each asks the server for one page of records
// the viewer can see (the services check scope; nothing hidden is listed or
// counted). Used by Client Components only.
import type { ActionResult } from "@/server/core/action-result";
import {
  searchTimeClientsAction,
  searchTimeEmployeesAction,
  searchTimeProjectsAction,
  searchTimeTasksAction,
} from "@/server/modules/timesheets/actions";
import type { PickerPage } from "@/server/modules/timesheets/options-service";
import { refLabel } from "./labels";

export interface PickerOption {
  value: string;
  label: string;
  hint?: string;
}

export type PickerLoad = (
  q: string,
  page: number,
) => Promise<
  | { ok: true; rows: PickerOption[]; hasMore: boolean }
  | { ok: false; message: string }
>;

export function toLoad<T>(
  call: (q: string, page: number) => Promise<ActionResult<PickerPage<T>>>,
  map: (row: T) => PickerOption,
): PickerLoad {
  return async (q, page) => {
    const res = await call(q, page);
    return res.ok
      ? { ok: true, rows: res.data.rows.map(map), hasMore: res.data.hasMore }
      : { ok: false, message: res.message };
  };
}

/** entry: projects time can be recorded in; filter: every visible project. */
export const projectLoad = (purpose: "entry" | "filter"): PickerLoad =>
  toLoad(
    (q, page) => searchTimeProjectsAction({ q, page, purpose }),
    (r) => ({ value: r.id, label: refLabel(r) }),
  );

export const taskLoad = (projectId: string): PickerLoad =>
  toLoad(
    (q, page) => searchTimeTasksAction({ q, page, projectId }),
    (r) => ({
      value: r.id,
      label: refLabel(r),
      ...(r.statusCategory === "completed" || r.statusCategory === "cancelled"
        ? { hint: r.statusCategory }
        : {}),
    }),
  );

export const employeeLoad = (
  args:
    | { purpose: "filter" }
    | { purpose: "entry"; projectId: string; workDate: string },
): PickerLoad =>
  toLoad(
    (q, page) => searchTimeEmployeesAction({ q, page, ...args }),
    (r) => ({
      value: r.userId,
      label: r.name,
      ...(r.active ? {} : { hint: "inactive" }),
    }),
  );

export const clientLoad: PickerLoad = toLoad(
  (q, page) => searchTimeClientsAction({ q, page }),
  (r) => ({ value: r.id, label: refLabel(r) }),
);
