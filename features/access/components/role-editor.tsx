"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { RegistryView, Scope } from "@/server/core/registry/types";
import { SCOPE_RANK } from "@/server/core/registry/types";
import { createRoleAction, updateRoleAction } from "@/server/modules/access/actions";
import {
  diff,
  type FieldLevelValue,
  fieldLevel,
  type Grants,
  isEmptyChange,
  labelFor,
  setAction,
  setFieldLevel,
} from "../lib/grant-editing";
import { SCOPE_HELP, SCOPE_LABELS } from "../lib/labels";
import { useServerAction } from "../lib/use-server-action";

export interface EditableRole {
  id: string;
  name: string;
  description: string | null;
  version: number;
  isProtected: boolean;
  grants: Grants;
  obsoleteKeys: string[];
}

interface Props {
  view: RegistryView;
  /** Best scope (or true) the actor may grant per key. */
  grantable: Record<string, Scope | true>;
  role?: EditableRole;
  /** Null when the actor may edit; otherwise why not. */
  lockedReason: string | null;
}

const NONE = "none";

function canGrantScope(grantable: Props["grantable"], key: string, scope: Scope | null): boolean {
  const g = grantable[key];
  if (g === undefined) return false;
  if (g === true || scope === null) return true;
  return SCOPE_RANK[g] >= SCOPE_RANK[scope];
}

export function RoleEditor({ view, grantable, role, lockedReason }: Props) {
  const router = useRouter();
  const { run, isPending } = useServerAction();
  const readOnly = lockedReason !== null;
  const original = useMemo<Grants>(() => role?.grants ?? {}, [role?.grants]);

  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [grants, setGrants] = useState<Grants>(original);
  const [confirming, setConfirming] = useState(false);
  const [conflict, setConflict] = useState(false);

  const change = useMemo(() => diff(original, grants), [original, grants]);
  const detailsChanged = role
    ? name.trim() !== role.name || (description.trim() || null) !== (role.description ?? null)
    : true;
  const dirty = !isEmptyChange(change) || detailsChanged;

  /** Keys the change would grant that the actor cannot grant (should be none). */
  const blocked = Object.entries(grants).filter(
    ([k, s]) => !(k in original && original[k] === s) && !canGrantScope(grantable, k, s),
  );

  function payload() {
    return {
      name: name.trim(),
      description: description.trim() || null,
      grants: Object.entries(grants).map(([key, scope]) => ({ key, scope })),
    };
  }

  async function save() {
    if (!role) {
      const res = await run(() => createRoleAction(payload()), { success: "Role created.", refresh: false });
      if (res.ok) router.push(`/admin/roles/${res.data.id}`);
      return;
    }
    const res = await run(
      () => updateRoleAction({ roleId: role.id, expectedVersion: role.version, ...payload() }),
      { success: "Role saved." },
    );
    setConfirming(false);
    if (!res.ok && res.code === "CONFLICT") setConflict(true);
  }

  if (role?.isProtected) {
    return (
      <Alert>
        <AlertTitle>Protected role</AlertTitle>
        <AlertDescription>
          Super Admin has every permission in every enabled module, including modules added later. Its
          permissions cannot be edited, and only the original administrator account can hold it.
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty) {
          toast.info("No changes to save.");
          return;
        }
        if (role) setConfirming(true);
        else void save();
      }}
    >
      {lockedReason && (
        <Alert>
          <AlertTitle>Read only</AlertTitle>
          <AlertDescription>{lockedReason}</AlertDescription>
        </Alert>
      )}
      {conflict && (
        <Alert variant="destructive">
          <AlertTitle>This role was changed by someone else</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            Your changes were not saved. Reload to see the latest version, then make your changes again.
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setConflict(false);
                window.location.reload();
              }}
            >
              Reload
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {role && role.obsoleteKeys.length > 0 && (
        <Alert>
          <AlertTitle>Unregistered permissions</AlertTitle>
          <AlertDescription>
            This role stores permissions from modules that are not installed. They grant nothing now and
            are kept when you save, so they apply again if the module is reinstalled:{" "}
            {role.obsoleteKeys.join(", ")}
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="role-name">Name</Label>
            <Input
              id="role-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={readOnly}
              maxLength={100}
              required
            />
          </div>
          <div className="space-y-2 md:col-span-2">
            <Label htmlFor="role-description">Description</Label>
            <Textarea
              id="role-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={readOnly}
              maxLength={500}
              rows={2}
            />
          </div>
        </CardContent>
      </Card>

      {view.modules.map((m) => (
        <Card key={m.key}>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              {m.label}
              {m.core && <Badge variant="outline">Core</Badge>}
            </CardTitle>
            <CardDescription>{m.description}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="divide-y rounded-md border">
              {m.actions.map((a) => {
                const current = grants[a.key];
                const granted = a.key in grants;
                const prereq = a.requires.length
                  ? `Requires ${a.requires.map((r) => labelFor(view, `${m.key}.${r}`)).join(", ")}.`
                  : null;
                const controlId = `perm-${a.key}`;
                return (
                  <div key={a.key} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                      <Label htmlFor={controlId} className="font-medium">
                        {a.label}
                      </Label>
                      {(a.description || prereq) && (
                        <p className="text-xs text-muted-foreground">
                          {[a.description, prereq].filter(Boolean).join(" ")}
                        </p>
                      )}
                    </div>
                    {a.scopes ? (
                      <Select
                        value={granted && current ? current : NONE}
                        onValueChange={(v) =>
                          setGrants((g) => setAction(view, g, a.key, v === NONE ? false : (v as Scope)))
                        }
                        disabled={readOnly}
                      >
                        <SelectTrigger id={controlId} className="w-full sm:w-44" aria-label={`${m.label}: ${a.label} scope`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NONE}>No access</SelectItem>
                          {a.scopes.map((s) => (
                            <SelectItem
                              key={s}
                              value={s}
                              disabled={!canGrantScope(grantable, a.key, s) && current !== s}
                            >
                              {SCOPE_LABELS[s]} — {SCOPE_HELP[s]}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Checkbox
                        id={controlId}
                        checked={granted}
                        disabled={readOnly || (!granted && !canGrantScope(grantable, a.key, null))}
                        onCheckedChange={(c) => setGrants((g) => setAction(view, g, a.key, c === true))}
                      />
                    )}
                  </div>
                );
              })}
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium">Field access</h3>
              {m.fields.length === 0 ? (
                <p className="text-xs text-muted-foreground">This module has no restricted fields.</p>
              ) : (
                <div className="divide-y rounded-md border">
                  {m.fields.map((f) => {
                    const level = fieldLevel(grants, f.readKey, f.editKey);
                    const id = `field-${f.readKey}`;
                    return (
                      <div key={f.readKey} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                        <div>
                          <Label htmlFor={id}>{f.label}</Label>
                          <p className="text-xs capitalize text-muted-foreground">{f.sensitivity}</p>
                        </div>
                        <Select
                          value={level}
                          onValueChange={(v) =>
                            setGrants((g) => setFieldLevel(g, f.readKey, f.editKey, v as FieldLevelValue))
                          }
                          disabled={readOnly}
                        >
                          <SelectTrigger id={id} className="w-full sm:w-44">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">None (hidden)</SelectItem>
                            <SelectItem
                              value="read"
                              disabled={level !== "read" && !canGrantScope(grantable, f.readKey, null)}
                            >
                              Read
                            </SelectItem>
                            <SelectItem
                              value="edit"
                              disabled={level !== "edit" && !canGrantScope(grantable, f.editKey, null)}
                            >
                              Edit (includes read)
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      ))}

      {!readOnly && (
        <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-background/95 py-3 backdrop-blur">
          {blocked.length > 0 && (
            <p role="alert" className="mr-auto self-center text-sm text-destructive">
              You cannot grant: {blocked.map(([k]) => labelFor(view, k)).join(", ")}
            </p>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={isPending || !dirty}
            onClick={() => {
              setName(role?.name ?? "");
              setDescription(role?.description ?? "");
              setGrants(original);
            }}
          >
            Discard changes
          </Button>
          <Button type="submit" disabled={isPending || blocked.length > 0 || name.trim().length < 2}>
            {isPending ? "Saving…" : role ? "Save changes" : "Create role"}
          </Button>
        </div>
      )}

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Save changes to {role?.name}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {detailsChanged && <p>Name or description changed.</p>}
                <ChangeList title="Granted" items={change.added.map((c) => labelWithScope(view, c.key, c.scope))} />
                <ChangeList
                  title="Changed"
                  items={change.changed.map(
                    (c) =>
                      `${labelFor(view, c.key)}: ${c.from ? SCOPE_LABELS[c.from] : "granted"} → ${c.to ? SCOPE_LABELS[c.to] : "granted"}`,
                  )}
                />
                <ChangeList title="Removed" items={change.removed.map((c) => labelWithScope(view, c.key, c.scope))} />
                <p className="text-muted-foreground">
                  Changes apply to every employee with this role on their next request.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={isPending}
              onClick={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              {isPending ? "Saving…" : "Save"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </form>
  );
}

function labelWithScope(view: RegistryView, key: string, scope: Scope | null) {
  return scope ? `${labelFor(view, key)} (${SCOPE_LABELS[scope]})` : labelFor(view, key);
}

function ChangeList({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <p className="font-medium text-foreground">{title}</p>
      <ul className="list-disc pl-5">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}
