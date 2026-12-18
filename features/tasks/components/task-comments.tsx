"use client";

import { useState } from "react";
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
import { formatUtc } from "@/features/access/lib/labels";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { MarkdownView } from "@/features/projects/components/markdown";
import { MarkdownEditor } from "@/features/projects/components/markdown-editor";
import { addCommentAction, editCommentAction, removeCommentAction } from "@/server/modules/tasks/actions";
import { COMMENT_BODY_MAX, COMMENT_EDIT_WINDOW_MINUTES } from "@/server/modules/tasks/constants";
import { editMinutesLeft } from "../lib/task-tree";

export interface CommentData {
  id: string;
  authorName: string;
  /** Null when removed: removed text is never sent. */
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  removed: boolean;
  version: number;
  canEdit: boolean;
  canRemove: boolean;
}

/**
 * Internal task comments (Markdown). Authors may edit their own comment for
 * 15 minutes; removal keeps a "removed" marker, never the text. Comments are
 * read-only in completed, cancelled and archived projects.
 */
export function TaskComments({
  taskId,
  comments,
  canAdd,
  readOnlyReason,
}: {
  taskId: string;
  comments: CommentData[];
  canAdd: boolean;
  readOnlyReason: string | null;
}) {
  const { run, isPending, error } = useServerAction();
  const [body, setBody] = useState("");
  const [editing, setEditing] = useState<{ id: string; version: number; body: string } | null>(null);
  const [removing, setRemoving] = useState<CommentData | null>(null);
  const now = new Date();

  return (
    <div className="space-y-4">
      {comments.length === 0 ? (
        <p className="text-sm text-muted-foreground">No comments yet.</p>
      ) : (
        <ol className="space-y-3">
          {comments.map((c) => {
            const left = c.canEdit ? editMinutesLeft(c.createdAt, now, COMMENT_EDIT_WINDOW_MINUTES) : 0;
            return (
              <li key={c.id} className="rounded-md border p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    <span className="font-medium text-foreground">{c.authorName}</span> · {formatUtc(c.createdAt)}
                    {c.editedAt && !c.removed && " · edited"}
                  </span>
                  {!c.removed && (c.canEdit || c.canRemove) && editing?.id !== c.id && (
                    <span className="flex gap-1">
                      {c.canEdit && left > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7"
                          title={`You can edit for about ${left} more minute${left === 1 ? "" : "s"}.`}
                          onClick={() => setEditing({ id: c.id, version: c.version, body: c.body ?? "" })}
                        >
                          Edit
                        </Button>
                      )}
                      {c.canRemove && (
                        <Button size="sm" variant="ghost" className="h-7" onClick={() => setRemoving(c)}>
                          Remove
                        </Button>
                      )}
                    </span>
                  )}
                </div>
                {c.removed ? (
                  <p className="mt-2 text-sm italic text-muted-foreground">This comment was removed.</p>
                ) : editing?.id === c.id ? (
                  <form
                    className="mt-2 space-y-2"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const res = await run(
                        () => editCommentAction({ commentId: c.id, expectedVersion: editing.version, body: editing.body }),
                        { success: "Comment saved." },
                      );
                      if (res.ok) setEditing(null);
                    }}
                  >
                    <MarkdownEditor
                      id={`comment-edit-${c.id}`}
                      value={editing.body}
                      onChange={(v) => setEditing({ ...editing, body: v })}
                      maxLength={COMMENT_BODY_MAX}
                      rows={4}
                    />
                    <div className="flex gap-2">
                      <Button size="sm" type="submit" disabled={isPending || !editing.body.trim()}>
                        Save
                      </Button>
                      <Button size="sm" type="button" variant="outline" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                ) : (
                  <MarkdownView source={c.body ?? ""} className="mt-2" />
                )}
              </li>
            );
          })}
        </ol>
      )}

      {readOnlyReason && <p className="text-sm text-muted-foreground">{readOnlyReason}</p>}
      {canAdd && (
        <form
          className="space-y-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const res = await run(() => addCommentAction({ taskId, body }), { success: "Comment added." });
            if (res.ok) setBody("");
          }}
        >
          <label htmlFor="new-comment" className="text-sm font-medium">
            Add a comment
          </label>
          <MarkdownEditor id="new-comment" value={body} onChange={setBody} maxLength={COMMENT_BODY_MAX} rows={4} />
          <p className="text-xs text-muted-foreground">
            Internal only. You can edit your comment for {COMMENT_EDIT_WINDOW_MINUTES} minutes after posting.
          </p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" size="sm" disabled={isPending || !body.trim()}>
            Comment
          </Button>
        </form>
      )}

      <AlertDialog open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this comment?</AlertDialogTitle>
            <AlertDialogDescription>
              Its text is hidden from everyone and a “removed” marker stays in its place. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const c = removing;
                setRemoving(null);
                if (c) void run(() => removeCommentAction({ commentId: c.id, expectedVersion: c.version }), { success: "Comment removed." });
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
