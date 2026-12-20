import { after } from "next/server";
import { handleLoginRequest } from "@/server/modules/portal/http";

// Public: emails a login link, when the address may use the client portal.
export const POST = (request: Request) => handleLoginRequest(request, after);
