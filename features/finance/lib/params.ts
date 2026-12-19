// Search parameters and expected refusals of the Finance pages.
import { isIsoDate } from "@/lib/company-time";
import { isAppError } from "@/server/core/authz/errors";

export type SearchParams = Record<string, string | string[] | undefined>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Typed readers of one request's query: a value that is not valid is absent. */
export function readParams(sp: SearchParams) {
  const text = (key: string) => {
    const v = sp[key];
    return (Array.isArray(v) ? v[0] : v) || undefined;
  };
  const when = (key: string, ok: (v: string) => boolean) => {
    const v = text(key);
    return v !== undefined && ok(v) ? v : undefined;
  };
  return {
    text,
    id: (key: string) => when(key, isUuid),
    date: (key: string) => when(key, isIsoDate),
    page: (key = "page") =>
      Math.min(10_000, Math.max(1, Number.parseInt(text(key) ?? "1", 10) || 1)),
    oneOf: <T extends string>(key: string, list: readonly T[]) =>
      list.find((x) => x === text(key)),
  };
}

export const isUuid = (v: string) => UUID.test(v);

/** The result, or the message of a refused parameter. Other errors throw. */
export async function attempt<T>(
  run: () => Promise<T>,
): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    return { ok: true, data: await run() };
  } catch (err) {
    if (
      isAppError(err) &&
      (err.code === "VALIDATION" || err.code === "NOT_FOUND")
    ) {
      return { ok: false, message: err.message };
    }
    throw err;
  }
}

/** For `.catch()`: not found (or out of scope) becomes null. */
export function nullIfMissing(err: unknown): null {
  if (isAppError(err) && err.code === "NOT_FOUND") return null;
  throw err;
}
