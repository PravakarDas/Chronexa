"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ActivityRow } from "@/features/shared/components/activity-table";
import { milestoneActivityAction } from "@/server/modules/tasks/actions";
import { TaskActivity } from "./task-activity";

/**
 * A milestone's Activity (tasks.view_activity), opened from the milestone
 * list. The server checks the permission and the milestone's visibility.
 */
export function MilestoneActivityButton({ milestoneId, name }: { milestoneId: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ rows: ActivityRow[]; total: number; pageSize: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load(p: number) {
    setError(null);
    const res = await milestoneActivityAction({ milestoneId, page: p });
    if (res.ok) {
      setData(res.data);
      setPage(p);
    } else setError(res.message);
  }

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => {
          setOpen(true);
          void load(1);
        }}
      >
        Activity
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Activity of {name}</DialogTitle>
            <DialogDescription>Newest first.</DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {!data && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
          {data && (
            <>
              {/* One page at a time; paging stays inside the dialog. */}
              <TaskActivity kind="milestone" rows={data.rows} page={1} total={data.rows.length} pageSize={data.pageSize} basePath="#" />
              {pages > 1 && (
                <div className="flex items-center justify-between text-sm text-muted-foreground">
                  <span>
                    Page {page} of {pages}
                  </span>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => void load(page - 1)}>
                      Previous
                    </Button>
                    <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => void load(page + 1)}>
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
