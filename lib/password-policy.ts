// Password policy for passwords Chronexa sets (invitation acceptance and
// password reset). Shared by the forms and the server; no React or server
// imports. Passwords must also satisfy the sign-in form's character rules
// (PASSWORD_REGEX), or the new password could not be typed into sign-in.
import { z } from "zod";
import { PASSWORD_REGEX } from "@/features/auth/schemas/password-validation";

export const NEW_PASSWORD_MIN_LENGTH = 12;
export const NEW_PASSWORD_MAX_LENGTH = 128;

export const newPasswordSchema = z
  .string()
  .min(
    NEW_PASSWORD_MIN_LENGTH,
    `Password must be at least ${NEW_PASSWORD_MIN_LENGTH} characters.`,
  )
  .max(
    NEW_PASSWORD_MAX_LENGTH,
    `Password must be at most ${NEW_PASSWORD_MAX_LENGTH} characters.`,
  )
  .regex(
    PASSWORD_REGEX,
    "Password must contain uppercase, lowercase, number, and special character (!@#$%^&*), and no other characters.",
  );

export function isAcceptableNewPassword(password: string): boolean {
  return newPasswordSchema.safeParse(password).success;
}
