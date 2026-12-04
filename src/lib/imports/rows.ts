/**
 * Shared rules for the Excel / CSV importers. Pure — safe to import from the client.
 *
 * The parse route returns EVERY row (the wizard imports exactly what it is given),
 * so the parse limit, the commit limit and the wizard's wording are one number.
 */
export const IMPORT_MAX_ROWS = 5000;

/** Why one row failed. Drizzle's own message is the whole SQL + params; the reason is on `cause`. */
export function importRowError(err: unknown): string {
  const e = err as { message?: string; cause?: { message?: string } } | null | undefined;
  return String(e?.cause?.message ?? e?.message ?? "insert failed").slice(0, 160);
}

/** 0-based data row -> the row number the person sees in the sheet (row 1 is the heading). */
export function toSheetRows<T extends { rowIndex: number }>(errors: T[]): T[] {
  return errors.map((e) => ({ ...e, rowIndex: e.rowIndex + 2 }));
}
