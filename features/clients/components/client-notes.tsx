"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { updateClientAction } from "@/server/modules/clients/actions";

/**
 * Internal notes. Rendered only for readers of clients.fields.internal_notes;
 * the server never sends the text to anyone else. Only the notes are sent on
 * save, so no other field is touched.
 */
export function ClientNotes({
  clientId,
  version,
  notes,
  canEdit,
}: {
  clientId: string;
  version: number;
  notes: string | null;
  canEdit: boolean;
}) {
  const { run, isPending, error } = useServerAction();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(notes ?? "");

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle>Internal notes</CardTitle>
        {canEdit && !editing && (
          <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
            Edit
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          Staff only; never shown to clients. The activity history records that notes changed, not what they say.
        </p>
        {editing ? (
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await run(
                () => updateClientAction({ clientId, expectedVersion: version, internalNotes: value }),
                { success: "Notes saved." },
              );
              if (res.ok) setEditing(false);
            }}
          >
            <Label htmlFor="client-notes" className="sr-only">
              Internal notes
            </Label>
            <Textarea
              id="client-notes"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={10}
              maxLength={10_000}
              disabled={isPending}
            />
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={isPending}>
                {isPending ? "Saving…" : "Save notes"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={isPending}
                onClick={() => {
                  setValue(notes ?? "");
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        ) : notes ? (
          <p className="whitespace-pre-line break-words text-sm">{notes}</p>
        ) : (
          <p className="text-sm text-muted-foreground">No internal notes.</p>
        )}
      </CardContent>
    </Card>
  );
}
