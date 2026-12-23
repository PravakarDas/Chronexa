import { Command } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PortalLinkPending } from "./portal-link-pending";
import { PortalSignOut } from "./portal-sign-out";

/** Header and frame of every signed-in portal page. */
export function PortalShell({
  email,
  secondsLeft,
  companyName,
  canSwitch = false,
  children,
}: {
  email: string;
  secondsLeft: number;
  companyName?: string;
  canSwitch?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-svh flex-col">
      <header className="border-b">
        <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <Command className="size-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="text-[15px] font-semibold tracking-tight">Chronexa Client Portal</p>
              {companyName && <p className="text-sm break-words text-muted-foreground">{companyName}</p>}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs break-all text-muted-foreground">{email}</span>
            {canSwitch && (
              <Button asChild size="sm" variant="outline">
                <Link href="/portal/companies">
                  Switch company
                  <PortalLinkPending />
                </Link>
              </Button>
            )}
            <PortalSignOut secondsLeft={secondsLeft} />
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 space-y-4 px-5 py-8">{children}</main>
    </div>
  );
}
