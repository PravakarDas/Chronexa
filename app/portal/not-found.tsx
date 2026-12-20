import Link from "next/link";
import { Button } from "@/components/ui/button";
import { AuthCard } from "@/features/auth/components/auth-card";

export default function PortalNotFound() {
  return (
    <AuthCard title="Not found">
      <p className="text-sm text-muted-foreground">This page does not exist, or you do not have access to it.</p>
      <Button asChild className="w-full">
        <Link href="/portal">Back to the Client Portal</Link>
      </Button>
    </AuthCard>
  );
}
