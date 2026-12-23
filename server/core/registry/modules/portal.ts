import { defineModule } from "../registry";

// Client portal (Module 13). Optional module, DISABLED by default, depends on
// Projects (and so on Clients); Tasks and Timesheets are optional. No existing
// role receives these permissions; Super Admin holds them implicitly. Grant
// them in Administration → Roles.
//
// These are staff permissions. Portal clients are not employees and hold no
// role or permission. The actions apply only to clients inside the actor's
// clients.view scope, checked by the portal services.
export const portalModule = defineModule({
  key: "portal",
  label: "Portal",
  description:
    "Client portal access: who may sign in for a client, activation and sessions.",
  core: false,
  defaultEnabled: false,
  dependsOn: ["projects"],
  actions: {
    view: {
      label: "View",
      description: "See the portal access of clients in your Clients scope.",
    },
    manage_access: {
      label: "Manage access",
      description:
        "Enable or disable the portal for a client, and grant, deactivate or remove access.",
      requires: ["view"],
    },
    revoke_sessions: {
      label: "Revoke sessions",
      description: "Sign out the portal users of a client.",
      requires: ["view"],
    },
  },
});
