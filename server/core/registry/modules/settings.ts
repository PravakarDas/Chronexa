import { defineModule } from "../registry";

// Company-wide system settings (separate from personal preferences under
// /settings). Reference data (countries, marketplaces, contact channels and
// later categories) is managed with settings.view / settings.manage at
// /admin/reference-data. Reading the active options inside an authorised
// client form does not need these permissions.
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
  entityTypes: ["setting", "country", "reference_item"],
});
