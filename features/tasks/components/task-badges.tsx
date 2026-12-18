import { Badge } from "@/components/ui/badge";
import { ProjectStatusBadge } from "@/features/projects/components/project-badges";
import type { TaskStatusCategory } from "@/server/modules/tasks/schema";

export { OverdueBadge, PriorityBadge, StatusDot } from "@/features/projects/components/project-badges";

/** A task status: the label carries the meaning, the dot is decoration. */
export function TaskStatusBadge({
  label,
  color,
  category,
  active = true,
}: {
  label: string;
  color: string;
  category: TaskStatusCategory;
  active?: boolean;
}) {
  return <ProjectStatusBadge label={label} color={color} category={category} active={active} />;
}

export function DueSoonBadge() {
  return (
    <Badge variant="outline" className="border-dashed">
      Due soon
    </Badge>
  );
}

export function ReadOnlyBadge() {
  return (
    <Badge variant="outline" className="border-dashed text-muted-foreground">
      Read-only
    </Badge>
  );
}
