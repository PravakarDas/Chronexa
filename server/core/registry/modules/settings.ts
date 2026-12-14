import { defineModule } from "../registry";

// Company-wide system settings (separate from personal preferences under
// /settings). No screens yet; registered so the module is core and its
// permissions can be granted when settings are added.
export const settingsModule = defineModule({
  key: "settings",
  label: "System settings",
  description: "Company-wide configuration.",
  core: true,
  defaultEnabled: true,
  actions: {
    view: { label: "View" },
    manage: { label: "Manage", requires: ["view"] },
  },
  entityTypes: ["setting"],
});
