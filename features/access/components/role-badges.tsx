import { Badge } from "@/components/ui/badge";

export function RoleTypeBadge({ isProtected, isSystem }: { isProtected: boolean; isSystem: boolean }) {
  if (isProtected) return <Badge>Protected</Badge>;
  if (isSystem) return <Badge variant="secondary">Preset</Badge>;
  return <Badge variant="outline">Custom</Badge>;
}

export function RoleStatusBadge({ isActive, archivedAt }: { isActive: boolean; archivedAt: Date | string | null }) {
  if (archivedAt) return <Badge variant="outline" className="text-muted-foreground">Archived</Badge>;
  return isActive ? <Badge variant="secondary">Active</Badge> : <Badge variant="outline">Inactive</Badge>;
}
