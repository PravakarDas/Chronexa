"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AuthCard } from "@/features/auth/components/auth-card";
import { postJson } from "@/lib/post-json";

export function PortalLogin({ ended }: { ended: boolean }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(value)) {
      setError("Enter a valid email address.");
      return;
    }
    setSubmitting(true);
    try {
      const { status, data } = await postJson("/portal/api/login", { email: value });
      // The same message whether or not the address is authorised.
      if (status === 200) setSent(true);
      else setError(String(data.message ?? "Something went wrong. Please try again."));
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  if (sent) {
    return (
      <AuthCard title="Client Portal">
        <p className="text-sm text-muted-foreground" role="status">
          If your email is authorised to access the Client Portal, you will receive a login link shortly.
        </p>
        <p className="text-sm text-muted-foreground">
          The link works once and expires in 60 minutes. Only the newest link works, and only a few can be requested per
          hour, so check your spam folder before asking for another.
        </p>
        <Button variant="outline" className="w-full" onClick={() => setSent(false)}>
          Request another link
        </Button>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Client Portal" description="Enter your authorised email address to receive a secure login link.">
      {ended && (
        <p className="text-sm text-muted-foreground" role="status">
          You are not signed in, or your session has ended. Request a new login link to continue.
        </p>
      )}
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="portal-login-email">Email address</Label>
          <Input
            id="portal-login-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            maxLength={254}
            required
            disabled={submitting}
            aria-invalid={!!error}
            aria-describedby={error ? "portal-login-error" : undefined}
          />
        </div>
        {error && (
          <p id="portal-login-error" role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? "Sending…" : "Send Login Link"}
        </Button>
      </form>
      <p className="text-sm text-muted-foreground">
        Login links expire after 60 minutes and work once. If yours no longer works, request a new one here.
      </p>
    </AuthCard>
  );
}
