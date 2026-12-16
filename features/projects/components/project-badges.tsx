import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  PRIORITY_LABELS,
  STATUS_CATEGORY_LABELS,
  type StatusColor,
} from "@/server/modules/projects/constants";
import type {
  ProjectPriority,
  ProjectStatusCategory,
} from "@/server/modules/projects/schema";

// The status colour is a small marker only; the meaning is always in the
// text, so the black-and-white theme and colour-blind users lose nothing.
const DOT: Record<StatusColor, string> = {
  gray: "bg-zinc-400",
  blue: "bg-blue-500",
  teal: "bg-teal-500",
  green: "bg-green-600",
  amber: "bg-amber-500",
  orange: "bg-orange-500",
  red: "bg-red-600",
  purple: "bg-purple-500",
};

export function StatusDot({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-2 shrink-0 rounded-full", DOT[color as StatusColor] ?? DOT.gray, className)}
    />
  );
}

export function ProjectStatusBadge({
  label,
  color,
  category,
  active = true,
  showCategory = false,
}: {
  label: string;
  color: string;
  category: ProjectStatusCategory;
  active?: boolean;
  showCategory?: boolean;
}) {
  return (
    <Badge
      variant={category === "completed" ? "secondary" : "outline"}
      className={cn("gap-1.5", category === "cancelled" && "text-muted-foreground")}
    >
      <StatusDot color={color} />
      {label}
      {showCategory && <span className="text-muted-foreground">· {STATUS_CATEGORY_LABELS[category]}</span>}
      {!active && <span className="text-muted-foreground">(inactive)</span>}
    </Badge>
  );
}

export function PriorityBadge({ priority }: { priority: ProjectPriority }) {
  return (
    <Badge
      variant={priority === "urgent" ? "default" : "outline"}
      className={cn(priority === "low" && "text-muted-foreground", priority === "high" && "font-semibold")}
    >
      {PRIORITY_LABELS[priority]}
    </Badge>
  );
}

export function ArchivedBadge() {
  return (
    <Badge variant="outline" className="border-dashed text-muted-foreground">
      Archived
    </Badge>
  );
}

export function OverdueBadge() {
  return (
    <Badge variant="outline" className="border-foreground font-semibold">
      Overdue
    </Badge>
  );
}

/** "Hidden client" placeholder: shown when the viewer cannot see the client. */
export function HiddenClient() {
  return <span className="text-muted-foreground">Restricted client</span>;
}
