import { defineModule } from "../registry";

export const rolesModule = defineModule({
  key: "roles",
  label: "Roles",
  description: "Create and configure roles and their permissions.",
  core: true,
  defaultEnabled: true,
  actions: {
    view: { label: "View" },
    create: { label: "Create", requires: ["view"] },
    edit: {
      label: "Edit",
      description: "Change name, permissions, and activate or deactivate.",
      requires: ["view"],
    },
    archive: {
      label: "Archive",
      description: "Archive and restore roles.",
      requires: ["view"],
    },
  },
  entityTypes: ["role"],
});
