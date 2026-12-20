// Input validation for staff-side portal management. Shapes only;
// authorization and business rules are in the services.
import { z } from "zod";
import { emailAddressSchema } from "@/lib/validation/common";

const uuid = z.string().uuid();
const version = z.number().int().min(1);

export const portalClientIdSchema = uuid;
export const portalProjectIdSchema = uuid;
export const portalTaskIdSchema = uuid;

/** Enabling or disabling: `expectedVersion` is the client's version. */
export const portalClientSchema = z.object({
  clientId: uuid,
  expectedVersion: version,
});

/** Normalised (trimmed, lower case) like a contact's email. */
export const addPortalAccessSchema = z.object({
  clientId: uuid,
  email: emailAddressSchema,
});

/** One access record: `expectedVersion` is the access record's version. */
export const portalAccessRefSchema = z.object({
  clientId: uuid,
  accessId: uuid,
  expectedVersion: version,
});
