"use client";

import { IconExternalLink } from "@tabler/icons-react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useServerAction } from "@/features/access/lib/use-server-action";
import { addLinkAction, removeLinkAction, updateLinkAction } from "@/server/modules/projects/actions";
import { VISIBILITY_LABELS } from "@/server/modules/projects/constants";
import type { RecordVisibility } from "@/server/modules/projects/schema";
import { safeMarkdownUrl } from "../lib/safe-url";
import type { LinkData } from "./project-detail";

type Draft = { title: string; url: string; visibility: RecordVisibility | "" };

function LinkFields({
  idPrefix,
  draft,
  onChange,
  disabled,
}: {
  idPrefix: string;
  draft: Draft;
  onChange: (d: Draft) => void;
  disabled: boolean;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-title`}>Title</Label>
        <Input
          id={`${idPrefix}-title`}
          value={draft.title}
          maxLength={200}
          required
          onChange={(e) => onChange({ ...draft, title: e.target.value })}
          disabled={disabled}
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-visibility`}>Visibility</Label>
        <Select
          value={draft.visibility}
          onValueChange={(v) => onChange({ ...draft, visibility: v as RecordVisibility })}
          disabled={disabled}
        >
          <SelectTrigger id={`${idPrefix}-visibility`} className="w-full">
            <SelectValue placeholder="Choose who may see it" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="internal">Internal (staff only)</SelectItem>
            <SelectItem value="client_visible">Client-visible</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2 sm:col-span-2">
        <Label htmlFor={`${idPrefix}-url`}>Address</Label>
        <Input
          id={`${idPrefix}-url`}
          value={draft.url}
          maxLength={2048}
          required
          inputMode="url"
          placeholder="https://"
          onChange={(e) => onChange({ ...draft, url: e.target.value })}
          disabled={disabled}
        />
        <p className="text-xs text-muted-foreground">http or https only. The link is never opened by the server.</p>
      </div>
    </div>
  );
}

/** Project links. Removal keeps the history (audited, hidden from this list). */
export function ProjectLinks({
  projectId,
  links,
  canManage,
}: {
  projectId: string;
  links: LinkData[];
  canManage: boolean;
}) {
  const { run, isPending, error, clearError } = useServerAction();
  const [draft, setDraft] = useState<Draft>({ title: "", url: "", visibility: "" });
  const [editing, setEditing] = useState<(Draft & { link: LinkData }) | null>(null);
  const [removing, setRemoving] = useState<LinkData | null>(null);

  return (
    <div className="space-y-4">
      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle>Add a link</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await run(() => addLinkAction({ projectId, ...draft }), { success: "Link added." });
                if (res.ok) setDraft({ title: "", url: "", visibility: "" });
              }}
            >
              <LinkFields idPrefix="new-link" draft={draft} onChange={setDraft} disabled={isPending} />
              {error && !editing && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <Button type="submit" disabled={isPending || !draft.title.trim() || !draft.url.trim() || !draft.visibility}>
                Add link
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Links</CardTitle>
        </CardHeader>
        <CardContent>
          {links.length === 0 ? (
            <p className="text-sm text-muted-foreground">No links.</p>
          ) : (
            <ul className="divide-y">
              {links.map((l) => {
                const href = safeMarkdownUrl(l.url);
                return (
                  <li key={l.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {href ? (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer nofollow"
                            referrerPolicy="no-referrer"
                            className="inline-flex items-center gap-1 font-medium underline-offset-4 hover:underline"
                          >
                            {l.title}
                            <IconExternalLink className="size-3.5" aria-label="(opens in a new tab)" />
                          </a>
                        ) : (
                          <span className="font-medium">{l.title}</span>
                        )}
                        <Badge variant={l.visibility === "client_visible" ? "secondary" : "outline"}>
                          {VISIBILITY_LABELS[l.visibility]}
                        </Badge>
                      </div>
                      <p className="truncate font-mono text-xs text-muted-foreground">{l.url}</p>
                    </div>
                    {canManage && (
                      <div className="flex shrink-0 gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isPending}
                          onClick={() => {
                            clearError();
                            setEditing({ link: l, title: l.title, url: l.url, visibility: l.visibility });
                          }}
                        >
                          Edit
                        </Button>
                        <Button size="sm" variant="outline" disabled={isPending} onClick={() => setRemoving(l)}>
                          Remove
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent>
          {editing && (
            <form
              className="space-y-4"
              onSubmit={async (e) => {
                e.preventDefault();
                const { link, ...d } = editing;
                const res = await run(
                  () =>
                    updateLinkAction({
                      linkId: link.id,
                      expectedVersion: link.version,
                      ...(d.title !== link.title ? { title: d.title } : {}),
                      ...(d.url !== link.url ? { url: d.url } : {}),
                      ...(d.visibility !== link.visibility ? { visibility: d.visibility } : {}),
                    }),
                  { success: "Link updated." },
                );
                if (res.ok) setEditing(null);
              }}
            >
              <DialogHeader>
                <DialogTitle>Edit link</DialogTitle>
                <DialogDescription>Changes are recorded in the project activity.</DialogDescription>
              </DialogHeader>
              <LinkFields
                idPrefix="edit-link"
                draft={editing}
                onChange={(d) => setEditing({ ...editing, ...d })}
                disabled={isPending}
              />
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setEditing(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={isPending}>
                  Save
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove “{removing?.title}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The link is removed from the project. The change stays in the project activity.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={async () => {
                const l = removing;
                setRemoving(null);
                if (l) await run(() => removeLinkAction({ linkId: l.id, expectedVersion: l.version }), { success: "Link removed." });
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
