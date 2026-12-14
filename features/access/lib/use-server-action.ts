"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import type { ActionResult } from "@/server/core/action-result";

/**
 * Runs a Server Action with pending state, a toast for the outcome and a
 * refresh so server-rendered data reflects the change.
 */
export function useServerAction() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function run<T>(
    action: () => Promise<ActionResult<T>>,
    opts: {
      success?: string;
      onSuccess?: (data: T) => void;
      refresh?: boolean;
    } = {},
  ): Promise<ActionResult<T>> {
    setError(null);
    return new Promise((resolve) => {
      startTransition(async () => {
        const res = await action();
        if (res.ok) {
          if (opts.success) toast.success(opts.success);
          opts.onSuccess?.(res.data);
          if (opts.refresh !== false) router.refresh();
        } else {
          const problems =
            (res.details?.problems as string[] | undefined) ?? [];
          const issues = (
            (res.details?.issues as { message: string }[] | undefined) ?? []
          ).map((i) => i.message);
          const detail = [...problems, ...issues].join(" ");
          const message = detail ? `${res.message} ${detail}` : res.message;
          setError(message);
          toast.error(message);
        }
        resolve(res);
      });
    });
  }

  return { run, isPending, error, clearError: () => setError(null) };
}
