"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

export const ALL = "__all";

/** Updates the URL query; any change other than the page resets paging. */
export function useUrlParams() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  function go(next: Record<string, string | number | undefined>) {
    const sp = new URLSearchParams(params.toString());
    let resetPage = false;
    for (const [k, v] of Object.entries(next)) {
      if (k === "page" || v === undefined) continue;
      resetPage = true;
      if (v !== "" && v !== ALL) sp.set(k, String(v));
      else sp.delete(k);
    }
    if (resetPage) sp.delete("page");
    if (next.page !== undefined) {
      if (Number(next.page) > 1) sp.set("page", String(next.page));
      else sp.delete("page");
    }
    const qs = sp.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  function clear(keep: string[] = []) {
    const sp = new URLSearchParams();
    for (const k of keep) {
      const v = params.get(k);
      if (v) sp.set(k, v);
    }
    const qs = sp.toString();
    router.push(qs ? `${pathname}?${qs}` : pathname);
  }

  return { params, go, clear };
}
