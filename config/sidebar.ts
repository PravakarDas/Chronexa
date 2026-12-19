import type { SidebarData } from "@/lib/types";
import {
  IconAdjustments,
  IconBriefcase,
  IconCash,
  IconClockHour4,
  IconCoin,
  IconDatabase,
  IconHistory,
  IconLayoutDashboard,
  IconLayoutKanban,
  IconListCheck,
  IconListDetails,
  IconPuzzle,
  IconSettings,
  IconShieldLock,
  IconTags,
  IconUsers,
} from "@tabler/icons-react";
import { Command } from "lucide-react";

// Single navigation definition for the sidebar and the command search.
// `permission` only hides links; every page checks permissions on the server.
export const sidebarData: SidebarData = {
  teams: [
    {
      name: "Chronexa",
      logo: Command,
      plan: "Project operations",
    },
  ],
  navGroups: [
    {
      title: "Overview",
      items: [
        {
          title: "Dashboard",
          url: "/dashboard",
          icon: IconLayoutDashboard,
        },
      ],
    },
    {
      title: "Operations",
      items: [
        {
          title: "Clients",
          url: "/clients",
          icon: IconBriefcase,
          permission: "clients.view",
        },
        {
          title: "Projects",
          url: "/projects",
          icon: IconLayoutKanban,
          permission: "projects.view",
        },
        {
          title: "Tasks",
          url: "/tasks",
          icon: IconListCheck,
          permission: "tasks.view",
        },
        {
          title: "Timesheets",
          url: "/timesheets",
          icon: IconClockHour4,
          permission: "timesheets.view",
        },
        {
          title: "Finance",
          url: "/finance",
          icon: IconCash,
          permission: "finance.view",
        },
        {
          title: "Tags",
          url: "/tags",
          icon: IconTags,
          permission: "tags.view",
        },
        {
          title: "My commissions",
          url: "/tags/commissions",
          icon: IconCoin,
          permission: "tags.view_own_commissions",
        },
      ],
    },
    {
      title: "Administration",
      items: [
        {
          title: "Roles",
          url: "/admin/roles",
          icon: IconShieldLock,
          permission: "roles.view",
        },
        {
          title: "Employees",
          url: "/admin/employees",
          icon: IconUsers,
          permission: "employees.view",
        },
        {
          title: "Modules",
          url: "/admin/modules",
          icon: IconPuzzle,
          permission: "modules.view",
        },
        {
          title: "Audit log",
          url: "/admin/audit",
          icon: IconHistory,
          permission: "audit.view",
        },
        {
          title: "Reference data",
          url: "/admin/reference-data",
          icon: IconDatabase,
          permission: "settings.view",
        },
        {
          title: "Project statuses",
          url: "/admin/project-statuses",
          icon: IconListDetails,
          permission: "projects.manage_statuses",
        },
        {
          title: "Task statuses",
          url: "/admin/task-statuses",
          icon: IconListCheck,
          permission: "tasks.manage_statuses",
        },
      ],
    },
    {
      title: "Account",
      items: [
        {
          title: "Settings",
          icon: IconSettings,
          items: [
            { title: "Profile", url: "/settings" },
            { title: "Account", url: "/settings/account" },
            { title: "Appearance", url: "/settings/appearance" },
            { title: "Notifications", url: "/settings/notifications" },
            {
              title: "Display",
              url: "/settings/display",
              icon: IconAdjustments,
            },
          ],
        },
      ],
    },
  ],
};
