import { handleLogout } from "@/server/modules/portal/http";

// Ends the portal session of this browser. The staff session is not involved.
export const POST = handleLogout;
