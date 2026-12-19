// Loaders for AsyncCombobox: one page of records the viewer can see.
import { refLabel } from "@/features/timesheets/lib/labels";
import { type PickerLoad, toLoad } from "@/features/timesheets/lib/pickers";
import {
  searchTagClientsAction,
  searchTagDevelopersAction,
  searchTagProjectsAction,
  searchTagTasksAction,
} from "@/server/modules/tags/actions";

const option = (r: { id: string; code: string; name: string }) => ({
  value: r.id,
  label: refLabel(r),
});

/** entry: projects a tag can be created in; filter: every visible one. */
export const projectLoad = (purpose: "entry" | "filter"): PickerLoad =>
  toLoad((q, page) => searchTagProjectsAction({ q, page, purpose }), option);

export const taskLoad = (projectId: string): PickerLoad =>
  toLoad((q, page) => searchTagTasksAction({ q, page, projectId }), option);

export const clientLoad: PickerLoad = toLoad(
  (q, page) => searchTagClientsAction({ q, page }),
  option,
);

export const developerLoad: PickerLoad = toLoad(
  (q, page) => searchTagDevelopersAction({ q, page }),
  (r) => ({ value: r.userId, label: r.name }),
);
