import "server-only";

// The application's module registry. To add a module: create a definition in
// ./modules and add it to APP_MODULES. No migration is needed for new
// permissions, and no existing role receives them automatically.
import { createRegistry } from "./registry";
import { auditModule } from "./modules/audit";
import { clientsModule } from "./modules/clients";
import { employeesModule } from "./modules/employees";
import { modulesModule } from "./modules/modules";
import { projectsModule } from "./modules/projects";
import { rolesModule } from "./modules/roles";
import { settingsModule } from "./modules/settings";

export const APP_MODULES = [
  rolesModule,
  employeesModule,
  modulesModule,
  auditModule,
  settingsModule,
  clientsModule,
  projectsModule,
] as const;

export const appRegistry = createRegistry(APP_MODULES);

export type { Registry } from "./registry";
