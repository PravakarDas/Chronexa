"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { AuthCard } from "@/features/auth/components/auth-card";
import { forgetFragmentToken, useFragmentToken } from "@/features/auth/lib/use-fragment-token";
import { postJson } from "@/lib/post-json";

export function PortalVerify() {
  const token = useFragmentToken();
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function signIn() {
    if (!token) return;
    setError(null);
    setSubmitting(true);
    try {
      const { status, data } = await postJson("/portal/api/verify", { token });
      if (status === 200) {
        forgetFragmentToken();
        // Chosen by the server. Replaces this page in the browser history.
        window.location.replace(String(data.redirectTo));
        return;
      }
      // Forgetting the refused token shows the "not valid" card below.
      if (status === 400) forgetFragmentToken();
      else setError(String(data.message ?? "Something went wrong. Please try again."));
    } catch {
      setError("Something went wrong. Please try again.");
    }
    setSubmitting(false);
  }

  if (token === undefined) {
    return (
      <AuthCard title="Client Portal">
        <p className="text-sm text-muted-foreground" role="status">
          Checking your login link…
        </p>
      </AuthCard>
    );
  }
  if (token === null && !submitting) {
    return (
      <AuthCard title="Login link not valid">
        <p className="text-sm text-muted-foreground" role="alert">
          This login link is invalid or has expired. Login links work once, for 60 minutes, and only the newest one works.
        </p>
        <Button asChild className="w-full">
          <Link href="/portal">Request a new login link</Link>
        </Button>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Client Portal" description="Confirm to finish signing in. Your session lasts 60 minutes.">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button className="w-full" onClick={signIn} disabled={submitting}>
        {submitting ? "Signing in…" : "Continue to Client Portal"}
      </Button>
    </AuthCard>
  );
}
