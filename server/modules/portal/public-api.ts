// What other modules may use from the portal: the client create form grants
// access inside its own transaction and sends the email after it commits;
// archiving a client and switching the module off end the sign-ins.
import "server-only";

export {
  type PendingActivation,
  deliverActivationEmail,
  grantPortalAccess,
} from "./grant-service";
export { revokeClientPortal, revokeEveryone } from "./revocation";
