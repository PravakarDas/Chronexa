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
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatDate } from "@/features/projects/lib/format";
import { cn } from "@/lib/utils";
import { isOpenStatus, plural } from "../lib/task-tree";
import { OverdueBadge, PriorityBadge, StatusDot } from "./task-badges";
import { type StatusChoice, statusRefusal, useTaskStatusChange } from "./task-status-control";
import type { TaskRowData } from "./tasks-table";

export interface TaskBoardCard extends TaskRowData {
  version: number;
}

export interface TaskBoardColumnData {
  status: StatusChoice;
  total: number;
  cards: TaskBoardCard[];
}

/**
 * Task Kanban board. Dragging a card, or choosing "Move to" from its menu
 * (keyboard friendly), calls the same changeTaskStatus action as the task
 * page: permissions, blockers (open subtasks, open predecessors), the
 * subtask choice on cancelling and version checks all apply. The move is
 * shown at once and rolled back when the server refuses it.
 */
export function TaskBoard({
  initialColumns,
  canMove,
  canCancel,
}: {
  initialColumns: TaskBoardColumnData[];
  canMove: boolean;
  canCancel: boolean;
}) {
  const [columns, setColumns] = useState(initialColumns);
  const [synced, setSynced] = useState(initialColumns);
  const [announcement, setAnnouncement] = useState("");
  const { change, dialog, isPending } = useTaskStatusChange();

  if (initialColumns !== synced) {
    setSynced(initialColumns);
    setColumns(initialColumns);
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );
  const can = { change: canMove, cancel: canCancel };

  async function move(cardId: string, toStatusId: string) {
    const from = columns.find((c) => c.cards.some((k) => k.id === cardId));
    const to = columns.find((c) => c.status.id === toStatusId);
    if (!from || !to || from.status.id === to.status.id) return;
    const card = from.cards.find((k) => k.id === cardId)!;
    const why = statusRefusal(from.status.category, to.status, can);
    if (why) {
      toast.error(why);
      return;
    }
    const before = columns;
    setColumns(
      columns.map((c) =>
        c.status.id === from.status.id
          ? { ...c, total: c.total - 1, cards: c.cards.filter((k) => k.id !== card.id) }
          : c.status.id === to.status.id
            ? {
                ...c,
                total: c.total + 1,
                cards: [{ ...card, status: to.status, overdue: card.overdue && isOpenStatus(to.status.category) }, ...c.cards],
              }
            : c,
      ),
    );
    setAnnouncement(`${card.code} moved to ${to.status.label}.`);
    const res = await change({ id: card.id, code: card.code, name: card.name, version: card.version, status: card.status }, to.status);
    if (!res.ok) {
      setColumns(before);
      setAnnouncement(`${card.code} could not be moved.`);
    }
  }

  function onDragEnd(e: DragEndEvent) {
    if (e.over) void move(String(e.active.id), String(e.over.id));
  }

  const targets = columns.filter((c) => c.status.active);
  const empty = columns.every((c) => c.total === 0);

  return (
    <>
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      {empty && <p className="text-sm text-muted-foreground">No tasks match these filters.</p>}
      <DndContext
        sensors={sensors}
        onDragEnd={onDragEnd}
        accessibility={{
          announcements: {
            onDragStart: ({ active }) => `Picked up task ${String(active.id)}.`,
            onDragOver: ({ over }) =>
              over ? `Over ${columns.find((c) => c.status.id === over.id)?.status.label ?? "a column"}.` : "Not over a column.",
            onDragEnd: ({ over }) =>
              over ? `Dropped on ${columns.find((c) => c.status.id === over.id)?.status.label ?? "a column"}.` : "Dropped.",
            onDragCancel: () => "Move cancelled.",
          },
        }}
      >
        <div className="flex gap-3 overflow-x-auto pb-4" aria-busy={isPending}>
          {columns.map((col) => (
            <Column key={col.status.id} col={col} droppable={canMove}>
              {col.cards.map((card) => (
                <Card
                  key={card.id}
                  card={card}
                  draggable={canMove}
                  menu={
                    canMove ? (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="icon" variant="ghost" className="size-7" aria-label={`Move ${card.code} to another status`}>
                            <IconDots className="size-4" aria-hidden />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuLabel>Move to</DropdownMenuLabel>
                          <DropdownMenuSeparator />
                          {targets
                            .filter((t) => t.status.id !== col.status.id)
                            .map((t) => {
                              const why = statusRefusal(col.status.category, t.status, can);
                              return (
                                <DropdownMenuItem
                                  key={t.status.id}
                                  disabled={!!why}
                                  title={why ?? undefined}
                                  onSelect={() => void move(card.id, t.status.id)}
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
      {dialog}
    </>
  );
}

function Column({ col, droppable, children }: { col: TaskBoardColumnData; droppable: boolean; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: col.status.id, disabled: !droppable || !col.status.active });
  const closed = !isOpenStatus(col.status.category);
  return (
    <section
      ref={setNodeRef}
      aria-label={`${col.status.label}, ${plural(col.total, "task")}`}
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
        {col.cards.length === 0 && <p className="px-1 py-4 text-center text-xs text-muted-foreground">No tasks</p>}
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

function Card({ card, draggable, menu }: { card: TaskBoardCard; draggable: boolean; menu: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: card.id, disabled: !draggable });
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
          aria-roledescription={draggable ? "Draggable task" : undefined}
          aria-label={draggable ? `${card.code} ${card.name}. Press space to pick up and move with arrow keys.` : undefined}
          className={cn("min-w-0 flex-1", draggable && "cursor-grab touch-none")}
        >
          <p className="font-mono text-xs text-muted-foreground">{card.code}</p>
        </div>
        {menu}
      </div>
      <Link href={`/tasks/${card.id}`} className="mt-1 block font-medium hover:underline">
        {card.name}
      </Link>
      <p className="mt-1 truncate text-xs text-muted-foreground">{card.project.name}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <PriorityBadge priority={card.priority} />
        {card.dueDate && <span className="text-xs text-muted-foreground">Due {formatDate(card.dueDate)}</span>}
        {card.overdue && <OverdueBadge />}
      </div>
      {card.ownerName && <p className="mt-2 text-xs text-muted-foreground">Owner: {card.ownerName}</p>}
    </article>
  );
}
