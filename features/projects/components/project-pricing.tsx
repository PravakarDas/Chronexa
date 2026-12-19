"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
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
import { OptionCombobox } from "@/features/clients/components/option-combobox";
import {
  CURRENCY_CODES,
  CURRENCY_MINOR_UNITS,
  DEFAULT_CURRENCY,
  formatAmount,
  toInputAmount,
} from "@/lib/currency";
import type { ActionResult } from "@/server/core/action-result";
import { setProjectPricingAction } from "@/server/modules/projects/actions";
import { PRICING_MODEL_RULES, PRICING_MODELS } from "@/server/modules/projects/constants";
import type { ProjectPricingModel } from "@/server/modules/projects/schema";
import { Row, type PricingData } from "./project-detail";

const CURRENCY_OPTIONS = CURRENCY_CODES.map((c) => ({ value: c, label: c, active: true }));

/**
 * Agreed pricing. Rendered only for readers of projects.fields.pricing (the
 * server sends nothing otherwise). Amounts are exact decimal strings with
 * the currency's own number of decimals; a missing amount means "not
 * agreed", never zero. No invoices, payments or totals here.
 */
export function ProjectPricing({
  projectId,
  pricing,
  canEdit,
  save = setProjectPricingAction,
}: {
  projectId: string;
  pricing: PricingData | null;
  canEdit: boolean;
  /** Finance passes its own action: the only way once financial records exist. */
  save?: (input: unknown) => Promise<ActionResult<{ version: number }>>;
}) {
  const { run, isPending, error } = useServerAction();
  const [editing, setEditing] = useState(false);
  const [model, setModel] = useState<ProjectPricingModel | "">(pricing?.pricingModel ?? "");
  const [currency, setCurrency] = useState(pricing?.currencyCode ?? DEFAULT_CURRENCY);
  const [amount, setAmount] = useState(
    pricing ? toInputAmount(pricing.agreedAmount ?? pricing.hourlyRate ?? "") : "",
  );

  const rule = model ? PRICING_MODEL_RULES[model] : null;
  const decimals = CURRENCY_MINOR_UNITS[currency] ?? 2;

  function startEdit() {
    setModel(pricing?.pricingModel ?? "");
    setCurrency(pricing?.currencyCode ?? DEFAULT_CURRENCY);
    setAmount(pricing ? toInputAmount(pricing.agreedAmount ?? pricing.hourlyRate ?? "") : "");
    setEditing(true);
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0">
        <CardTitle>Pricing</CardTitle>
        {canEdit && !editing && (
          <Button size="sm" variant="outline" onClick={startEdit}>
            {pricing ? "Edit" : "Set pricing"}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          Restricted financial information. The agreed terms only; invoices and payments are not part of projects.
        </p>
        {editing ? (
          <form
            className="max-w-xl space-y-4"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!model) return;
              const res = await run(
                () =>
                  save({
                    projectId,
                    expectedPricingVersion: pricing?.version ?? null,
                    pricingModel: model,
                    currencyCode: currency,
                    agreedAmount: rule?.amount === "agreed" ? amount : null,
                    hourlyRate: rule?.amount === "hourly" ? amount : null,
                  }),
                { success: "Pricing saved." },
              );
              if (res.ok) setEditing(false);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="pricing-model">Pricing model</Label>
                <Select value={model} onValueChange={(v) => setModel(v as ProjectPricingModel)} disabled={isPending}>
                  <SelectTrigger id="pricing-model" className="w-full">
                    <SelectValue placeholder="Choose a model" />
                  </SelectTrigger>
                  <SelectContent>
                    {PRICING_MODELS.map((m) => (
                      <SelectItem key={m} value={m}>
                        {PRICING_MODEL_RULES[m].label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {rule && <p className="text-xs text-muted-foreground">{rule.help}</p>}
              </div>
              <div className="space-y-2">
                <Label htmlFor="pricing-currency">Currency</Label>
                <OptionCombobox
                  id="pricing-currency"
                  value={currency}
                  onChange={setCurrency}
                  options={CURRENCY_OPTIONS}
                  placeholder="Currency"
                  searchPlaceholder="Search currency codes…"
                  allowClear={false}
                  disabled={isPending}
                />
              </div>
              {rule && rule.amount !== "none" && (
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="pricing-amount">
                    {rule.amount === "hourly" ? "Hourly rate" : model === "monthly" ? "Monthly amount" : "Agreed amount"}{" "}
                    <span className="font-normal text-muted-foreground">(optional)</span>
                  </Label>
                  <Input
                    id="pricing-amount"
                    inputMode="decimal"
                    autoComplete="off"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder={decimals ? `0.${"0".repeat(decimals)}` : "0"}
                    maxLength={40}
                    disabled={isPending}
                  />
                  <p className="text-xs text-muted-foreground">
                    {currency} amounts take {decimals === 0 ? "no decimals" : `up to ${decimals} decimal${decimals === 1 ? "" : "s"}`}.
                    Leave empty if not agreed yet. Amounts are never rounded.
                  </p>
                </div>
              )}
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={isPending || !model}>
                {isPending ? "Saving…" : "Save pricing"}
              </Button>
              <Button type="button" variant="outline" disabled={isPending} onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : pricing ? (
          <dl className="max-w-xl divide-y">
            <Row label="Model" value={PRICING_MODEL_RULES[pricing.pricingModel].label} />
            <Row label="Currency" value={pricing.currencyCode} />
            {PRICING_MODEL_RULES[pricing.pricingModel].amount === "agreed" && (
              <Row
                label={pricing.pricingModel === "monthly" ? "Monthly amount" : "Agreed amount"}
                value={pricing.agreedAmount ? formatAmount(pricing.agreedAmount, pricing.currencyCode) : "Not agreed yet"}
              />
            )}
            {PRICING_MODEL_RULES[pricing.pricingModel].amount === "hourly" && (
              <Row
                label="Hourly rate"
                value={pricing.hourlyRate ? formatAmount(pricing.hourlyRate, pricing.currencyCode) : "Not agreed yet"}
              />
            )}
          </dl>
        ) : (
          <p className="text-sm text-muted-foreground">No pricing has been recorded.</p>
        )}
      </CardContent>
    </Card>
  );
}
