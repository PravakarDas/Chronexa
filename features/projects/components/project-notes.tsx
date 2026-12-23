"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useServerAction } from "@/features/access/lib/use-server-action";
import type { ActionResult } from "@/server/core/action-result";
import { updateProjectAction } from "@/server/modules/projects/actions";
import { CLIENT_NOTES_MAX, INTERNAL_NOTES_MAX } from "@/server/modules/projects/constants";
import { MarkdownView } from "./markdown";
import { MarkdownEditor } from "./markdown-editor";

/** One Markdown note with its editor; `save` sends the new text. */
export function NotesCard({
  id,
  title,
  help,
  save,
  value,
  max,
  canEdit,
}: {
  id: string;
  title: string;
  help: string;
  save: (text: string) => Promise<ActionResult<unknown>>;
  value: string | null;
  max: number;
  canEdit: boolean;
}) {
  const { run, isPending, error } = useServerAction();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value ?? "");

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle>{title}</CardTitle>
        {canEdit && !editing && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setText(value ?? "");
              setEditing(true);
            }}
          >
            Edit
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">{help}</p>
        {editing ? (
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await run(() => save(text), { success: "Notes saved." });
              if (res.ok) setEditing(false);
            }}
          >
            <MarkdownEditor id={id} value={text} onChange={setText} maxLength={max} rows={10} disabled={isPending} />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={isPending}>
                {isPending ? "Saving…" : "Save notes"}
              </Button>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : value ? (
          <MarkdownView source={value} />
        ) : (
          <p className="text-sm text-muted-foreground">No notes.</p>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Client-visible notes (every viewer of the project) and internal notes
 * (projects.fields.internal_notes readers only; the server never sends the
 * text to anyone else). The activity history records that notes changed,
 * not what they say.
 */
export function ProjectNotes({
  projectId,
  version,
  clientNotes,
  internalNotes,
  canUpdate,
  notesRead,
  notesEdit,
}: {
  projectId: string;
  version: number;
  clientNotes: string | null;
  internalNotes: string | null | undefined;
  canUpdate: boolean;
  notesRead: boolean;
  notesEdit: boolean;
}) {
  // Only the one field is sent, so nothing else is touched.
  const save = (field: "clientNotes" | "internalNotes") => (text: string) =>
    updateProjectAction({ projectId, expectedVersion: version, [field]: text });
  return (
    <div className="space-y-4">
      <NotesCard
        id="project-client-notes"
        title="Client-visible notes"
        help="Notes that may be shared with the client. Do not write anything here that the client must not see."
        save={save("clientNotes")}
        value={clientNotes}
        max={CLIENT_NOTES_MAX}
        canEdit={canUpdate}
      />
      {notesRead && (
        <NotesCard
          id="project-internal-notes"
          title="Internal notes"
          help="Staff only; never shown to clients."
          save={save("internalNotes")}
          value={internalNotes ?? null}
          max={INTERNAL_NOTES_MAX}
          canEdit={canUpdate && notesEdit}
        />
      )}
    </div>
  );
}
