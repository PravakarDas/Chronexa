"use server";

import { type ActionResult, runAction } from "@/server/core/action-result";
import { exportAuditCsv } from "./service";

export async function exportAuditCsvAction(
  input: unknown,
): Promise<
  ActionResult<{
    filename: string;
    csv: string;
    rowCount: number;
    truncated: boolean;
  }>
> {
  return runAction((actor) => exportAuditCsv(actor, input));
}
