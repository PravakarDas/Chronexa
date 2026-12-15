"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordRequirements } from "@/components/shared/password-requirements";
import { authClient } from "@/lib/auth-client";
import { NEW_PASSWORD_MIN_LENGTH, newPasswordSchema } from "@/lib/password-policy";
import { forgetFragmentToken, useFragmentToken } from "../lib/use-fragment-token";
import { blockDisallowedPasswordChars } from "../schemas/password-validation";
import { AuthCard } from "./auth-card";

const INVALID = "This reset link is invalid or has expired. Request a new one.";

export function ResetPassword() {
  const token = useFragmentToken();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [invalid, setInvalid] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const parsed = newPasswordSchema.safeParse(password);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Choose a stronger password.");
      return;
    }
    if (password !== confirm) {
      setError("The passwords do not match.");
      return;
    }
    if (!token) return;
    setSubmitting(true);
    try {
      const res = await authClient.resetPassword({ newPassword: password, token });
      if (!res.error) {
        forgetFragmentToken();
        setPassword("");
        setConfirm("");
        setDone(true);
      } else if (res.error.status === 429) {
        setError("Too many attempts. Wait a minute and try again.");
      } else if ((res.error as { code?: string }).code === "PASSWORD_POLICY") {
        setError(res.error.message ?? "Choose a stronger password.");
      } else {
        setInvalid(true);
      }
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (token === undefined) {
    return (
      <AuthCard title="Reset your password">
        <p className="text-sm text-muted-foreground" role="status">
          Loading…
        </p>
      </AuthCard>
    );
  }
  if (!token || invalid) {
    return (
      <AuthCard title="Link not valid">
        <p className="text-sm text-muted-foreground" role="alert">
          {INVALID}
        </p>
        <Button asChild className="w-full">
          <Link href="/forgot-password">Request a new link</Link>
        </Button>
      </AuthCard>
    );
  }
  if (done) {
    return (
      <AuthCard title="Password changed">
        <p className="text-sm text-muted-foreground" role="status">
          Your password was changed and you were signed out everywhere. Sign in with the new password.
        </p>
        <Button asChild className="w-full">
          <Link href="/sign-in">Sign in</Link>
        </Button>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Choose a new password">
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="new-password">New password</Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onBeforeInput={blockDisallowedPasswordChars}
            maxLength={128}
            required
            disabled={submitting}
          />
          <PasswordRequirements password={password} minLength={NEW_PASSWORD_MIN_LENGTH} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="confirm-password">Confirm password</Label>
          <Input
            id="confirm-password"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            onBeforeInput={blockDisallowedPasswordChars}
            maxLength={128}
            required
            disabled={submitting}
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? "Saving…" : "Change password"}
        </Button>
      </form>
    </AuthCard>
  );
}
