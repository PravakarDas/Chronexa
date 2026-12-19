// Page access of the Finance area. finance.view is checked by the layout
// and again here; each section adds its own rule (financeSections). The
// services decide on every read and write.
import "server-only";
import { redirect } from "next/navigation";
import { requirePagePermission } from "@/server/core/authz/current-actor";
import {
  type FinanceSections,
  financeSections,
} from "@/server/modules/finance/options-service";

export async function requireFinanceSection(section: keyof FinanceSections) {
  const { actor } = await requirePagePermission("finance.view");
  const sections = financeSections(actor);
  if (!sections[section]) redirect("/forbidden");
  return { actor, sections };
}
