// Shared input schemas (names, email addresses, international phone numbers,
// free-text labels, optional dates). Shapes only: authorization and business
// rules live in the services. Used by Employees and Clients; messages are
// unchanged from the original employee schemas.
import { z } from "zod";

// Letters (any script), marks, digits, spaces and common name punctuation.
export const PERSON_NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .,'’-]*$/u;
// Free text for titles and labels: no control characters or markup.
export const LABEL_RE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,&()'’/+_#:-]*$/u;
// International numbers: optional leading +, then digits and the usual
// separators. 7–15 digits (E.164 allows at most 15).
export const PHONE_CHARS_RE = /^\+?[0-9][0-9 ().-]{4,38}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const personNameSchema = z
  .string()
  .trim()
  .min(2, "Name must be at least 2 characters.")
  .max(100, "Name must be at most 100 characters.")
  .regex(PERSON_NAME_RE, "Name contains characters that are not allowed.");

/** Trimmed, lower-cased (normalised) email address. */
export const emailAddressSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "Email must be at most 254 characters.")
  .pipe(z.email("Enter a valid email address."));

/** "" / null / undefined → null; otherwise trimmed and checked. */
export function optionalText(
  max: number,
  label: string,
  re: RegExp,
  message: string,
) {
  return z
    .union([z.string(), z.null()])
    .optional()
    .transform((v) => (v == null ? null : v.trim()))
    .transform((v) => (v === "" ? null : v))
    .pipe(
      z
        .string()
        .max(max, `${label} must be at most ${max} characters.`)
        .regex(re, message)
        .nullable(),
    );
}

export function phoneDigits(v: string): number {
  return v.replace(/\D/g, "").length;
}

export const phoneSchema = optionalText(
  40,
  "Phone",
  PHONE_CHARS_RE,
  "Enter a phone number such as +880 1712 345678.",
).refine(
  (v) => {
    if (v === null) return true;
    const digits = phoneDigits(v);
    return digits >= 7 && digits <= 15;
  },
  { message: "A phone number has 7 to 15 digits." },
);

/** Optional calendar date (YYYY-MM-DD) between 1950 and 2100. */
export const optionalDateSchema = z
  .union([z.string(), z.null()])
  .optional()
  .transform((v) => (v == null || v.trim() === "" ? null : v.trim()))
  .refine(
    (v) => {
      if (v === null) return true;
      if (!DATE_RE.test(v)) return false;
      const d = new Date(`${v}T00:00:00Z`);
      if (Number.isNaN(d.getTime())) return false;
      // Rejects 2026-02-31 and similar (Date rolls them over).
      if (d.toISOString().slice(0, 10) !== v) return false;
      const year = d.getUTCFullYear();
      return year >= 1950 && year <= 2100;
    },
    { message: "Enter a valid date (YYYY-MM-DD)." },
  );
