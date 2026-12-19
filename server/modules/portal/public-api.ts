// What other modules may use from the portal: the client create form grants
// access inside its own transaction and sends the email after it commits.
import "server-only";

export {
  type PendingActivation,
  deliverActivationEmail,
  grantPortalAccess,
} from "./grant-service";
