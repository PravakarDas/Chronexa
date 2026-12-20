"use client";

import { Button } from "@/components/ui/button";
import { AuthCard } from "@/features/auth/components/auth-card";

// Unexpected failures only. The message never holds details.
export default function PortalError() {
  return (
    <AuthCard title="Something went wrong">
      <p role="alert" className="text-sm text-muted-foreground">
        This page could not be loaded. Try again in a moment.
      </p>
      <Button className="w-full" onClick={() => window.location.reload()}>
        Try again
      </Button>
    </AuthCard>
  );
}
