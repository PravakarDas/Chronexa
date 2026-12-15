import type { Metadata } from "next";
import { ResetPassword } from "@/features/auth/components/reset-password";

// The token is in the URL fragment; the page reads it client-side, removes
// it from the address bar and posts it to /api/auth/reset-password.
export const metadata: Metadata = { title: "Choose a new password", referrer: "no-referrer", robots: { index: false } };

export default function ResetPasswordPage() {
  return <ResetPassword />;
}
