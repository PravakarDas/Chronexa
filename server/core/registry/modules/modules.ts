import { defineModule } from "../registry";

export const modulesModule = defineModule({
  key: "modules",
  label: "Modules",
  description: "Enable or disable optional modules company-wide.",
  core: true,
  defaultEnabled: true,
  actions: {
    view: { label: "View" },
    manage: { label: "Enable / disable", requires: ["view"] },
  },
  entityTypes: ["module"],
});
