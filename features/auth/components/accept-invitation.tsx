"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordRequirements } from "@/components/shared/password-requirements";
import { NEW_PASSWORD_MIN_LENGTH, newPasswordSchema } from "@/lib/password-policy";
import { forgetFragmentToken, useFragmentToken } from "../lib/use-fragment-token";
import { blockDisallowedPasswordChars } from "../schemas/password-validation";
import { AuthCard } from "./auth-card";

type State =
  | { kind: "loading" }
  | { kind: "invalid" }
  | { kind: "ready"; name: string; email: string }
  | { kind: "done" };

const INVALID =
  "This invitation link is invalid or has expired. Ask your administrator to send a new invitation.";

async function post(path: string, body: unknown) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  let data: Record<string, unknown> = {};
  try {
    data = await res.json();
  } catch {
    // Non-JSON error page.
  }
  return { status: res.status, data };
}

export function AcceptInvitation() {
  const token = useFragmentToken();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (token === undefined) return;
    let cancelled = false;
    (async () => {
      if (!token) {
        if (!cancelled) setState({ kind: "invalid" });
        return;
      }
      const { status, data } = await post("/api/invitations/preview", { token });
      if (cancelled) return;
      if (status === 200 && data.valid === true) {
        setState({ kind: "ready", name: String(data.name), email: String(data.email) });
      } else if (status === 429) {
        setError("Too many attempts. Wait a minute and reload this page.");
        setState({ kind: "invalid" });
      } else {
        setState({ kind: "invalid" });
      }
    })().catch(() => !cancelled && setState({ kind: "invalid" }));
    return () => {
      cancelled = true;
    };
  }, [token]);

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
      const { status, data } = await post("/api/invitations/accept", { token, password });
      if (status === 200) {
        forgetFragmentToken();
        setPassword("");
        setConfirm("");
        setState({ kind: "done" });
      } else if (status === 422) {
        setError(String(data.message ?? "Choose a stronger password."));
      } else if (status === 429) {
        setError("Too many attempts. Wait a minute and try again.");
      } else {
        setState({ kind: "invalid" });
      }
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (state.kind === "loading") {
    return (
      <AuthCard title="Activate your account">
        <p className="text-sm text-muted-foreground" role="status">
          Checking your invitation…
        </p>
      </AuthCard>
    );
  }
  if (state.kind === "invalid") {
    return (
      <AuthCard title="Invitation not valid">
        <p className="text-sm text-muted-foreground" role="alert">
          {error ?? INVALID}
        </p>
        <Button asChild variant="outline" className="w-full">
          <Link href="/sign-in">Go to sign in</Link>
        </Button>
      </AuthCard>
    );
  }
  if (state.kind === "done") {
    return (
      <AuthCard title="Your account is ready">
        <p className="text-sm text-muted-foreground" role="status">
          Your password is set. Sign in with your work email and the new password.
        </p>
        <Button asChild className="w-full">
          <Link href="/sign-in">Sign in</Link>
        </Button>
      </AuthCard>
    );
  }
  return (
    <AuthCard
      title="Activate your account"
      description={
        <>
          Welcome, {state.name}. Choose a password for <span className="font-medium">{state.email}</span>.
        </>
      }
    >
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
          {submitting ? "Activating…" : "Set password and activate"}
        </Button>
      </form>
    </AuthCard>
  );
}
