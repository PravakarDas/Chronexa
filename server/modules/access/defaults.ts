// Seed roles created by migration 0001. Kept in sync with the SQL by a test
// (test/global-setup.ts compares a freshly migrated database to this list).
// These are presets only: authorization never checks role names or keys.
import type { Scope } from "../../core/registry/types";

export interface DefaultRole {
  key: string;
  name: string;
  isProtected: boolean;
  isSystem: boolean;
  isActive: boolean;
  grants: ReadonlyArray<readonly [string, Scope | null]>;
}

export const DEFAULT_ROLES: readonly DefaultRole[] = [
  {
    key: "super_admin",
    name: "Super Admin",
    isProtected: true,
    isSystem: true,
    isActive: true,
    grants: [],
  },
  {
    key: "admin",
    name: "Admin",
    isProtected: false,
    isSystem: true,
    isActive: true,
    grants: [
      ["roles.view", null],
      ["roles.create", null],
      ["roles.edit", null],
      ["roles.archive", null],
      ["employees.view", "all"],
      ["employees.assign_role", null],
      ["modules.view", null],
      ["modules.manage", null],
      ["audit.view", "all"],
      ["audit.export", "all"],
    ],
  },
  {
    key: "manager",
    name: "Manager",
    isProtected: false,
    isSystem: true,
    isActive: true,
    grants: [
      ["roles.view", null],
      ["employees.view", "all"],
      ["audit.view", "own"],
    ],
  },
  {
    key: "developer",
    name: "Developer",
    isProtected: false,
    isSystem: true,
    isActive: true,
    grants: [],
  },
];
