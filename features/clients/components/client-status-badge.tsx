import { Badge } from "@/components/ui/badge";

/** Black-and-white status badge; meaning is in the text, not the colour. */
export function ClientStatusBadge({
  status,
  archived,
}: {
  status: "active" | "inactive";
  archived: boolean;
}) {
  if (archived) {
    return (
      <Badge variant="outline" className="border-dashed text-muted-foreground">
        Archived
      </Badge>
    );
  }
  return (
    <Badge
      variant={status === "active" ? "secondary" : "outline"}
      className={status === "inactive" ? "text-muted-foreground" : undefined}
    >
      {status === "active" ? "Active" : "Inactive"}
    </Badge>
  );
}

export const CLIENT_TYPE_LABELS = {
  individual: "Individual",
  company: "Company",
} as const;
