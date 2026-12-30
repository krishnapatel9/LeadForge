/** Small request-body checks; a bad field is a 422 naming it. */
import type { Context } from "hono";
import { HttpError } from "./errors.ts";

export async function jsonBody(c: Context, optional = false): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text && optional) return {};
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch {}
  throw new HttpError(422, "Body must be a JSON object");
}

export function str(body: Record<string, unknown>, key: string, max = 1000): string {
  const value = optStr(body, key, max);
  if (value === null) throw new HttpError(422, `${key} is required`);
  return value;
}

export function optStr(body: Record<string, unknown>, key: string, max = 1000): string | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) throw new HttpError(422, `${key} must be text of at most ${max} characters`);
  return value;
}

export function strList(body: Record<string, unknown>, key: string): string[] {
  const value = body[key] ?? [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw new HttpError(422, `${key} must be a list of text`);
  return value;
}
