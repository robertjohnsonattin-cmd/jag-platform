import { logger } from './logger';

// One place for every Gemini call in the API (receipts, rent slips, listing price, AI coach).
// The model is set on the VM with GEMINI_MODEL (currently gemini-3.5-flash) so it can be upgraded
// without a deploy; the fallback below only matters on a machine with no GEMINI_MODEL.
export const GEMINI_MODEL_DEFAULT = 'gemini-3.5-flash';

export function geminiModel(): string {
  return process.env.GEMINI_MODEL || GEMINI_MODEL_DEFAULT;
}

export function geminiUrl(key: string): string {
  return `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel()}:generateContent?key=${key}`;
}

/**
 * Reads one image (or PDF) with a prompt and a response schema, and returns the model's JSON text.
 * Returns null on any failure (no key, network, upstream error) after logging it under `entity`;
 * callers treat null as "couldn't read it" and fall back to a person.
 */
export async function readImageAsJson(
  entity: string,
  prompt: string,
  file: { buffer: Buffer; mimeType: string },
  responseSchema: Record<string, unknown>,
): Promise<string | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    logger.warn({ entity, action: 'SKIP', reason: 'GEMINI_API_KEY not configured' });
    return null;
  }
  let res: Response;
  try {
    res = await fetch(geminiUrl(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [
          { text: prompt },
          { inlineData: { mimeType: file.mimeType, data: file.buffer.toString('base64') } },
        ] }],
        generationConfig: { responseMimeType: 'application/json', responseSchema },
      }),
    });
  } catch (e) {
    logger.error({ entity, action: 'GEMINI_FETCH_FAILED', error_message: (e as Error).message });
    return null;
  }
  if (!res.ok) {
    logger.error({ entity, action: 'GEMINI_ERROR', status: res.status, body: (await res.text()).slice(0, 500) });
    return null;
  }
  type GeminiResp = { candidates?: Array<{ content: { parts: Array<{ text: string }> } }> };
  const data = (await res.json()) as GeminiResp;
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
}

/** "image/jpeg; charset=…" → "image/jpeg", or null when the type isn't in `supported`. */
export function baseMime(mimeType: string, supported: ReadonlySet<string>): string | null {
  const base = (mimeType.split(';')[0] ?? mimeType).toLowerCase();
  return supported.has(base) ? base : null;
}
