/** Canonical forms for identity fields, so dedupe and opt-out lookups always match. */
export const normalizeEmail = (value: string) => value.trim().toLowerCase();

/** 'https://www.Acme.com/about' -> 'acme.com' */
export function normalizeDomain(value: string): string {
  let raw = value.trim().toLowerCase();
  if (!raw.includes("://")) raw = "http://" + raw;
  try {
    return new URL(raw).hostname.replace(/\.+$/, "").replace(/^www\./, "");
  } catch {
    return "";
  }
}
