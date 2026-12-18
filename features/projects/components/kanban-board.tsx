"use client";

import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { IconDots } from "@tabler/icons-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { changeProjectStatusAction, getKanbanAction } from "@/server/modules/projects/actions";
import { CANCELLATION_REASON_MAX, isClosedCategory } from "@/server/modules/projects/constants";
import type { ProjectStatusCategory } from "@/server/modules/projects/schema";
import { formatDate } from "../lib/format";
import { HiddenClient, OverdueBadge, PriorityBadge, StatusDot } from "./project-badges";
import type { ProjectRowData } from "./projects-table";

export interface KanbanCard extends ProjectRowData {
  version: number;
}

export interface KanbanColumnData {
  status: { id: string; label: string; category: ProjectStatusCategory; color: string; active: boolean };
  total: number;
  cards: KanbanCard[];
}

interface Allowed {
  changeStatus: boolean;
  cancel: boolean;
  reopen: boolean;
}

/** A move waiting for the user's input (completion date, reason, confirmation). */
type Pending =
  | { kind: "complete"; card: KanbanCard; from: string; to: KanbanColumnData["status"]; date: string }
  | { kind: "cancel"; card: KanbanCard; from: string; to: KanbanColumnData["status"]; reason: string }
  | { kind: "reopen"; card: KanbanCard; from: string; to: KanbanColumnData["status"] }
  | {
      kind: "cascade";
      card: KanbanCard;
      from: string;
      to: KanbanColumnData["status"];
      reason: string;
      openTasks: number;
      openMilestones: number;
    };

type MoveExtra = {
  completionDate?: string;
  cancellationReason?: string;
  confirmedOpenTasks?: number;
  confirmedOpenMilestones?: number;
};

/**
 * Kanban board. Moving a card calls the same changeProjectStatus action as
 * the detail page (permissions, lifecycle rules, version checks). The move
 * is shown immediately and rolled back if the server refuses it; on a
 * version conflict the board is reloaded.
 */
export function KanbanBoard({
  initialColumns,
  allowed,
  today,
  query,
  canEditReason,
}: {
  initialColumns: KanbanColumnData[];
  allowed: Allowed;
  today: string;
  /** The board's filters, used to reload it after a conflict. */
  query: Record<string, string>;
  /** projects.fields.internal_notes edit: may record a cancellation reason. */
  canEditReason: boolean;
}) {
  const router = useRouter();
  const [columns, setColumns] = useState(initialColumns);
  const [synced, setSynced] = useState(initialColumns);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, startTransition] = useTransition();
  const [announcement, setAnnouncement] = useState("");

  // New server data (router.refresh or filter change) replaces local state.
  if (initialColumns !== synced) {
    setSynced(initialColumns);
    setColumns(initialColumns);
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  function columnOf(cardId: string) {
    return columns.find((c) => c.cards.some((k) => k.id === cardId));
  }

  /** Why a move is not possible, or null when it may be attempted. */
  function refusal(fromCat: ProjectStatusCategory, to: KanbanColumnData["status"]): string | null {
    if (!allowed.changeStatus) return "You cannot change project statuses.";
    if (!to.active) return "This status is inactive and cannot be chosen.";
    if (isClosedCategory(fromCat) && isClosedCategory(to.category))
      return "Reopen the project before closing it differently.";
    if (isClosedCategory(fromCat) && !allowed.reopen) return "You cannot reopen projects.";
    if (to.category === "cancelled" && !allowed.cancel) return "You cannot cancel projects.";
    return null;
  }

  function requestMove(cardId: string, toStatusId: string) {
    const from = columnOf(cardId);
    const to = columns.find((c) => c.status.id === toStatusId);
    if (!from || !to || from.status.id === to.status.id) return;
    const card = from.cards.find((k) => k.id === cardId);
    if (!card) return;
    const why = refusal(from.status.category, to.status);
    if (why) {
      toast.error(why);
      return;
    }
    if (to.status.category === "completed") {
      setPending({ kind: "complete", card, from: from.status.id, to: to.status, date: today });
    } else if (to.status.category === "cancelled") {
      setPending({ kind: "cancel", card, from: from.status.id, to: to.status, reason: "" });
    } else if (isClosedCategory(from.status.category)) {
      setPending({ kind: "reopen", card, from: from.status.id, to: to.status });
    } else {
      commit(card, from.status.id, to.status, {});
    }
  }

  function moveLocally(cols: KanbanColumnData[], card: KanbanCard, fromId: string, toId: string, toStatus: KanbanColumnData["status"]) {
    return cols.map((c) => {
      if (c.status.id === fromId) {
        return { ...c, total: c.total - 1, cards: c.cards.filter((k) => k.id !== card.id) };
      }
      if (c.status.id === toId) {
        return { ...c, total: c.total + 1, cards: [{ ...card, status: toStatus, overdue: false }, ...c.cards] };
      }
      return c;
    });
  }

  async function reload() {
    const res = await getKanbanAction(query);
    if (res.ok) {
      setColumns(res.data.columns as KanbanColumnData[]);
    }
  }

  function commit(
    card: KanbanCard,
    fromId: string,
    to: KanbanColumnData["status"],
    extra: MoveExtra,
  ) {
    const before = columns;
    setColumns(moveLocally(columns, card, fromId, to.id, to));
    setAnnouncement(`${card.name} moved to ${to.label}.`);
    startTransition(async () => {
      const res = await changeProjectStatusAction({
        projectId: card.id,
        expectedVersion: card.version,
        statusId: to.id,
        ...extra,
      });
      if (res.ok) {
        toast.success(`${card.code} moved to ${to.label}.`);
        router.refresh();
        return;
      }
      setColumns(before);
      setAnnouncement(`${card.name} could not be moved.`);
      // Open tasks or milestones (C5): ask to confirm cancelling them too.
      if (res.details?.needsConfirmation && to.category === "cancelled") {
        setPending({
          kind: "cascade",
          card,
          from: fromId,
          to,
          reason: extra.cancellationReason ?? "",
          openTasks: Number(res.details.openTasks ?? 0),
          openMilestones: Number(res.details.openMilestones ?? 0),
        });
        return;
      }
      toast.error(res.message);
      if (res.code === "CONFLICT" || res.code === "NOT_FOUND") await reload();
    });
  }

  function onDragEnd(e: DragEndEvent) {
    if (!e.over) return;
    requestMove(String(e.active.id), String(e.over.id));
  }

  const moveTargets = columns.filter((c) => c.status.active);

  return (
    <>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <DndContext
        sensors={sensors}
        onDragEnd={onDragEnd}
        accessibility={{
          announcements: {
            onDragStart: ({ active }) => `Picked up ${cardName(columns, String(active.id))}.`,
            onDragOver: ({ over }) => (over ? `Over ${colLabel(columns, String(over.id))}.` : "Not over a column."),
            onDragEnd: ({ over }) => (over ? `Dropped on ${colLabel(columns, String(over.id))}.` : "Dropped."),
            onDragCancel: () => "Move cancelled.",
          },
        }}
      >
        <div className="flex gap-3 overflow-x-auto pb-4" aria-busy={busy}>
          {columns.map((col) => (
            <Column key={col.status.id} col={col} draggable={allowed.changeStatus}>
              {col.cards.map((card) => (
                <Card
                  key={card.id}
                  card={card}
                  draggable={allowed.changeStatus}
                  moveMenu={
                    allowed.changeStatus ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${card.name} to another status`}>
                            <IconDots className="size-4" aria-hidden />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuLabel>Move to</DropdownMenuLabel>
                          <DropdownMenuSeparator />
                          {moveTargets
                            .filter((t) => t.status.id !== col.status.id)
                            .map((t) => {
                              const why = refusal(col.status.category, t.status);
                              return (
                                <DropdownMenuItem
                                  key={t.status.id}
                                  disabled={!!why}
                                  title={why ?? undefined}
                                  onSelect={() => requestMove(card.id, t.status.id)}
                                >
                                  <StatusDot color={t.status.color} className="mr-1" />
                                  {t.status.label}
                                </DropdownMenuItem>
                              );
                            })}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : null
                  }
                />
              ))}
            </Column>
          ))}
        </div>
      </DndContext>

      <Dialog open={pending?.kind === "complete"} onOpenChange={(o) => !o && setPending(null)}>
        <DialogContent>
          {pending?.kind === "complete" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const p = pending;
                setPending(null);
                commit(p.card, p.from, p.to, { completionDate: p.date });
              }}
              className="space-y-4"
            >
              <DialogHeader>
                <DialogTitle>Complete {pending.card.name}</DialogTitle>
                <DialogDescription>
                  The project moves to “{pending.to.label}”. Enter the date the work was completed (today by default, company time).
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-2">
                <Label htmlFor="kanban-completion-date">Completion date</Label>
                <Input
                  id="kanban-completion-date"
                  type="date"
                  required
                  max={today}
                  value={pending.date}
                  onChange={(e) => setPending({ ...pending, date: e.target.value })}
                />
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setPending(null)}>
                  Cancel
                </Button>
                <Button type="submit">Complete project</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={pending?.kind === "cancel"} onOpenChange={(o) => !o && setPending(null)}>
        <DialogContent>
          {pending?.kind === "cancel" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const p = pending;
                setPending(null);
                commit(p.card, p.from, p.to, canEditReason && p.reason.trim() ? { cancellationReason: p.reason } : {});
              }}
              className="space-y-4"
            >
              <DialogHeader>
                <DialogTitle>Cancel {pending.card.name}</DialogTitle>
                <DialogDescription>
                  The project moves to “{pending.to.label}”. Nothing is deleted; it can be reopened later by someone allowed to.
                </DialogDescription>
              </DialogHeader>
              {canEditReason && (
                <div className="space-y-2">
                  <Label htmlFor="kanban-cancel-reason">Reason (optional, internal)</Label>
                  <Textarea
                    id="kanban-cancel-reason"
                    rows={3}
                    maxLength={CANCELLATION_REASON_MAX}
                    value={pending.reason}
                    onChange={(e) => setPending({ ...pending, reason: e.target.value })}
                  />
                </div>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setPending(null)}>
                  Keep project
                </Button>
                <Button type="submit" variant="destructive">
                  Cancel project
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={pending?.kind === "cascade"} onOpenChange={(o) => !o && setPending(null)}>
        <AlertDialogContent>
          {pending?.kind === "cascade" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Cancel {pending.card.name} and its open work?</AlertDialogTitle>
                <AlertDialogDescription>
                  The project still has {pending.openTasks} open or on-hold task{pending.openTasks === 1 ? "" : "s"} and{" "}
                  {pending.openMilestones} open milestone{pending.openMilestones === 1 ? "" : "s"}. They are cancelled together
                  with the project. Completed and cancelled ones are not changed. If you go back, nothing is changed.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Go back</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    const p = pending;
                    setPending(null);
                    commit(p.card, p.from, p.to, {
                      ...(canEditReason && p.reason.trim() ? { cancellationReason: p.reason } : {}),
                      confirmedOpenTasks: p.openTasks,
                      confirmedOpenMilestones: p.openMilestones,
                    });
                  }}
                >
                  Cancel project and open work
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={pending?.kind === "reopen"} onOpenChange={(o) => !o && setPending(null)}>
        <AlertDialogContent>
          {pending?.kind === "reopen" && (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Reopen {pending.card.name}</AlertDialogTitle>
                <AlertDialogDescription>
                  The project moves to “{pending.to.label}”. Its completion or cancellation details are cleared on the project and kept in its history.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    const p = pending;
                    setPending(null);
                    commit(p.card, p.from, p.to, {});
                  }}
                >
                  Reopen
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function cardName(cols: KanbanColumnData[], id: string) {
  for (const c of cols) {
    const k = c.cards.find((x) => x.id === id);
    if (k) return k.name;
  }
  return "project";
}
function colLabel(cols: KanbanColumnData[], id: string) {
  return cols.find((c) => c.status.id === id)?.status.label ?? "column";
}

function Column({
  col,
  draggable,
  children,
}: {
  col: KanbanColumnData;
  draggable: boolean;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: col.status.id, disabled: !draggable || !col.status.active });
  const closed = isClosedCategory(col.status.category);
  return (
    <section
      ref={setNodeRef}
      aria-label={`${col.status.label}, ${col.total} project${col.total === 1 ? "" : "s"}`}
      className={cn(
        "flex w-72 shrink-0 flex-col rounded-md border bg-muted/30",
        isOver && "ring-2 ring-foreground",
        !col.status.active && "border-dashed",
      )}
    >
      <header className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <h2 className="flex items-center gap-2 text-sm font-medium">
          <StatusDot color={col.status.color} />
          {col.status.label}
          {!col.status.active && <span className="text-xs font-normal text-muted-foreground">(inactive)</span>}
        </h2>
        <span className="text-xs text-muted-foreground">{col.total}</span>
      </header>
      <div className="flex min-h-24 flex-col gap-2 p-2">
        {children}
        {col.cards.length === 0 && <p className="px-1 py-4 text-center text-xs text-muted-foreground">No projects</p>}
        {col.total > col.cards.length && (
          <p className="px-1 text-center text-xs text-muted-foreground">
            Showing {closed ? "the latest " : ""}
            {col.cards.length} of {col.total}. Use the list view to see all.
          </p>
        )}
      </div>
    </section>
  );
}

function Card({ card, draggable, moveMenu }: { card: KanbanCard; draggable: boolean; moveMenu: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: card.id,
    disabled: !draggable,
  });
  return (
    <article
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform) }}
      className={cn("rounded-md border bg-background p-3 text-sm shadow-xs", isDragging && "z-10 opacity-80 shadow-md")}
    >
      <div className="flex items-start justify-between gap-2">
        <div
          {...(draggable ? listeners : {})}
          {...(draggable ? attributes : {})}
          aria-roledescription={draggable ? "Draggable project" : undefined}
          aria-label={draggable ? `${card.code} ${card.name}. Press space to pick up and move with arrow keys.` : undefined}
          className={cn("min-w-0 flex-1", draggable && "cursor-grab touch-none")}
        >
          <p className="font-mono text-xs text-muted-foreground">{card.code}</p>
        </div>
        {moveMenu}
      </div>
      <Link href={`/projects/${card.id}`} className="mt-1 block font-medium hover:underline">
        {card.name}
      </Link>
      <p className="mt-1 truncate text-xs text-muted-foreground">{card.client ? card.client.name : <HiddenClient />}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <PriorityBadge priority={card.priority} />
        {card.deadline && <span className="text-xs text-muted-foreground">Due {formatDate(card.deadline)}</span>}
        {card.overdue && <OverdueBadge />}
      </div>
      {card.ownerName && <p className="mt-2 text-xs text-muted-foreground">Owner: {card.ownerName}</p>}
    </article>
  );
}
