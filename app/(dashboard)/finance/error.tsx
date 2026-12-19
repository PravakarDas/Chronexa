"use client";

import { Button } from "@/components/ui/button";

// Unexpected failures only: missing and out-of-scope records are a 404, and
// refused permissions redirect to /forbidden before rendering.
export default function FinanceError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div role="alert" className="space-y-3 rounded-md border p-6">
      <h2 className="text-lg font-semibold">Finance could not be loaded</h2>
      <p className="text-sm text-muted-foreground">
        Something went wrong on our side. If you were recording a payment,
        check the payments list before recording it again.
      </p>
      <Button variant="outline" onClick={reset}>
        Try again
      </Button>
    </div>
  );
}
