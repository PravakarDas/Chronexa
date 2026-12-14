"use client";

// Permission snapshot from the server (see buildClientPermissions). Used only
// to hide UI the user cannot use; the server re-checks every operation.
import type { ClientPermissions } from "@/server/core/authz/client-permissions";
import { createContext, type ReactNode, useCallback, useContext } from "react";

const PermissionsContext = createContext<ClientPermissions | null>(null);

export function PermissionsProvider({
  value,
  children,
}: {
  value: ClientPermissions;
  children: ReactNode;
}) {
  return (
    <PermissionsContext.Provider value={value}>
      {children}
    </PermissionsContext.Provider>
  );
}

export function usePermissions(): ClientPermissions | null {
  return useContext(PermissionsContext);
}

/** True when the snapshot allows the key. False outside the provider. */
export function useCan(): (key: string) => boolean {
  const p = useContext(PermissionsContext);
  return useCallback((key: string) => !!p && Object.hasOwn(p.allowed, key), [p]);
}
