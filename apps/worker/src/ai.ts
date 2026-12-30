/** Single wrapper for every Gemini call (REST API): retries, model fallback, friendly errors. */
import type { Env } from "./env.ts";

const BASE = "https://generativelanguage.googleapis.com/v1beta";
export const DEFAULT_MODEL = "gemini-3.5-flash";

// Set once if Google answers 404 for the configured model; lasts as long as the isolate.
let switchedTo: string | null = null;
export const resetModel = () => { switchedTo = null; };
export const currentModel = (env: Env) => switchedTo ?? env.LEADFORGE_MODEL ?? DEFAULT_MODEL;

export class AIError extends Error {}
class GeminiHttpError extends Error {
  constructor(public code: number, message: string) { super(message); }
}

/** 2.5 Flash takes a thinking budget, other 2.x nothing, Gemini 3+ a level (a budget of 0 is rejected). */
export function thinkingConfig(model: string): object | undefined {
  const m = /^gemini-(\d+)(?:\.(\d+))?-/.exec(model);
  if (!m) return undefined;
  if (Number(m[1]) >= 3) return { thinkingLevel: "low" };
  if (m[1] === "2" && m[2] === "5" && model.includes("flash")) return { thinkingBudget: 0 };
  return undefined;
}

/** The newest stable gemini-N-flash in the list (lite only if there's no plain flash). */
export function pickModel(models: { name?: string; supportedGenerationMethods?: string[] }[]): string | null {
  let best: { name: string; key: number[] } | null = null;
  for (const item of models) {
    const name = (item.name ?? "").replace(/^models\//, "");
    const m = /^gemini-(\d+)(?:\.(\d+))?-flash(-lite)?$/.exec(name);
    if (!m || !item.supportedGenerationMethods?.includes("generateContent")) continue;
    const key = [m[3] ? 0 : 1, Number(m[1]), Number(m[2] ?? 0)];
    const diff = best ? key.map((v, i) => v - best!.key[i]).find((d) => d !== 0) : 1;
    if ((diff ?? 0) > 0) best = { name, key };
  }
  return best?.name ?? null;
}

async function call(env: Env, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${BASE}/${path}`, {
    method: body ? "POST" : "GET",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY!, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new GeminiHttpError(res.status, (await res.text()).slice(0, 2000));
  return res.json();
}

export function friendlyError(code: number | null, text: string, model: string): string {
  if (text.includes("API_KEY_INVALID") || text.includes("API key not valid") || code === 401 || code === 403) {
    return "Gemini rejected the API key. Check GEMINI_API_KEY in the Worker's secrets (Cloudflare).";
  }
  if (code === 429) return "Gemini's free-tier rate limit was reached. Wait about a minute, then try again.";
  if (code === 404) return `The Gemini model '${model}' isn't available to this key. Set LEADFORGE_MODEL to a model your key can use.`;
  if (code !== null && code >= 500) return "Gemini is having problems right now. Try again in a minute.";
  if (code === 400) return "Gemini refused the request (400). See the Worker log for details.";
  return `The AI call failed: ${text.slice(0, 200)}`;
}

function parseJson(text: string): Record<string, unknown> {
  const clean = text.trim().replace(/^```(json)?/, "").replace(/```$/, "").trim();
  const data = JSON.parse(clean);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new SyntaxError("expected a JSON object");
  return data;
}

export async function callStructured(
  env: Env,
  prompt: { system: string; template: string },
  vars: Record<string, unknown>,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
): Promise<Record<string, unknown>> {
  if (!env.GEMINI_API_KEY) throw new AIError("GEMINI_API_KEY is not set; AI research and drafting are unavailable.");
  const user = prompt.template.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? ""));
  let last: unknown;
  let switched = false;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const model = currentModel(env);
    try {
      const thinking = thinkingConfig(model);
      const data = await call(env, `models/${model}:generateContent`, {
        systemInstruction: { parts: [{ text: prompt.system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: {
          responseMimeType: "application/json",
          maxOutputTokens: 8192,
          ...(thinking && { thinkingConfig: thinking }),
        },
      });
      const parts: any[] = data.candidates?.[0]?.content?.parts ?? [];
      return parseJson(parts.filter((p) => !p.thought).map((p) => p.text ?? "").join(""));
    } catch (err) {
      last = err;
      if (err instanceof GeminiHttpError) {
        if (err.code === 404 && !switched) {
          switched = true;
          const found = await call(env, "models?pageSize=1000").then((d) => pickModel(d.models ?? []), () => null);
          if (found && found !== model) {
            console.warn(`Gemini model ${model} returned 404; switching to ${found}. Set LEADFORGE_MODEL=${found}.`);
            switchedTo = found;
            attempt--;
            continue;
          }
        }
        if (err.code !== 429 && err.code < 500) break;
        if (attempt < 3) await sleep(2000 * attempt);
      }
      console.warn(`AI call failed (attempt ${attempt}/3): ${err}`);
    }
  }

  if (last instanceof SyntaxError) throw new AIError("Gemini returned an unreadable answer three times. Try again.");
  const http = last instanceof GeminiHttpError ? last : null;
  throw new AIError(friendlyError(http?.code ?? null, String((last as Error)?.message ?? last), currentModel(env)), { cause: last });
}

/** Cheap check that the key works and the model exists (no tokens generated). */
export async function probe(env: Env): Promise<void> {
  try {
    await call(env, `models/${currentModel(env)}`);
  } catch (err) {
    const code = err instanceof GeminiHttpError ? err.code : null;
    throw new AIError(friendlyError(code, String((err as Error).message), currentModel(env)));
  }
}
