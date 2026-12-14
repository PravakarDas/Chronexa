"use client";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/auth-context";
import { UserX } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";

// Signed in, but no active employee record or active role.
export function NoAccessError() {
  const { logout } = useAuth();
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);

  return (
    <div className="h-svh w-full">
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2 px-6">
        <UserX className="h-24 w-24 text-muted-foreground" />
        <h1 className="mt-4 text-3xl font-bold">No staff access</h1>
        <p className="max-w-md text-center text-muted-foreground">
          Your account is signed in but has no active staff role. Contact your
          administrator to be assigned a role.
        </p>
        <div className="mt-6">
          <Button
            disabled={signingOut}
            onClick={async () => {
              setSigningOut(true);
              await logout();
              router.replace("/sign-in");
            }}
          >
            Sign out
          </Button>
        </div>
      </div>
    </div>
  );
}
