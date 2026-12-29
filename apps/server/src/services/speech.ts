import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { ReverbDb } from '../db/client.js';
import { aiKeys } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { decryptSecret, encryptSecret } from './crypto.js';

export const DEFAULT_SPEECH_MODEL = 'google/gemini-3.8-flash-lite-tts';
export const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1';
export const SAMPLE_SPEECH_TEXT = 'Hi! Ready to learn?';

const MODELS_CACHE_MS = 10 * 60 * 1000;
const META_TIMEOUT_MS = 8_000;
const SPEECH_TIMEOUT_MS = 15_000;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const SERVER_KEY_ID = 'tts_openrouter';

export interface SpeechModelInfo {
  id: string;
  voices: string[];
  formats: string[];
}

export interface StoredSpeechConfig {
  id: string;
  apiKey: string;
  keyTail: string;
  model: string;
}

export type AudioFormat = 'mp3' | 'wav' | 'pcm';

/**
 * Pick the audio format to ask OpenRouter for: mp3 if offered, else wav, else pcm.
 */
export function chooseFormat(formats: string[]): AudioFormat {
  const lower = new Set(formats.map((f) => f.trim().toLowerCase()));
  if (lower.has('mp3')) return 'mp3';
  if (lower.has('wav')) return 'wav';
  if (lower.has('pcm')) return 'pcm';
  return 'mp3';
}

/**
 * Pick a voice when switching to a model: keep the current one if it exists,
 * else Kore, else the first en-US voice, else the first English voice, else the first.
 */
export function pickVoice(voices: string[], currentVoice: string): string {
  if (voices.length === 0) return '';
  if (currentVoice && voices.includes(currentVoice)) return currentVoice;
  if (voices.includes('Kore')) return 'Kore';
  const enUs = voices.find((v) => /^en-US/i.test(v));
  if (enUs) return enUs;
  const en = voices.find((v) => /(^|[-_\s])en([-_\s]|$)|english/i.test(v));
  if (en) return en;
  return voices[0];
}

/** Extract sample rate from a Content-Type header (e.g. `audio/pcm; rate=24000`), defaulting to 24000. */
export function parseSampleRate(contentType: string | null): number {
  if (!contentType) return 24000;
  const match = contentType.match(/(?:^|;\s*)(?:rate|sample_rate|samplerate)\s*=\s*(\d+)/i);
  if (!match) return 24000;
  const rate = Number(match[1]);
  return Number.isInteger(rate) && rate >= 8000 && rate <= 192000 ? rate : 24000;
}

/** Wrap raw mono 16-bit little-endian PCM bytes in a standard 44-byte WAV header. */
export function pcmToWav(pcm: Buffer, sampleRate = 24000): Buffer {
  const channels = 1;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Short opaque cache tag that changes whenever model or voice changes (never reveals the key). */
export function speechConfigTag(model: string, voice: string): string {
  return crypto.createHash('sha256').update(`${model}\0${voice}`).digest('hex').slice(0, 12);
}

/** Cache tag for voice samples: changes with the model and the sample sentence. */
export function speechSampleTag(model: string, sentence = SAMPLE_SPEECH_TEXT): string {
  return crypto.createHash('sha256').update(`${model}\0${sentence}`).digest('hex').slice(0, 12);
}

/** Read a fetch response body with a strict byte cap so an oversized answer cannot exhaust memory. */
async function readCappedBuffer(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('Audio response exceeded size limit.');
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Audio response exceeded size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
}

function isLimitOrBudgetError(detail: string): boolean {
  if (/limit|budget/i.test(detail)) return true;
  try {
    const parsed = JSON.parse(detail) as {
      error?: { message?: unknown; metadata?: { limit_source?: unknown; [k: string]: unknown } };
    };
    const msg = typeof parsed?.error?.message === 'string' ? parsed.error.message : '';
    const meta = parsed?.error?.metadata;
    if (/limit|budget/i.test(msg)) return true;
    if (meta && (meta.limit_source !== undefined || /limit|budget/i.test(JSON.stringify(meta)))) return true;
  } catch {
    // Non-JSON error body already checked by regex above.
  }
  return false;
}

function describeFailure(status: number | null, detail: string): string {
  if (status === null || status >= 500) return 'OpenRouter: could not be reached. Using device voices.';
  if (status === 401) return 'OpenRouter: key is no longer accepted. Using device voices.';
  if (status === 402 || (status === 403 && isLimitOrBudgetError(detail))) {
    return "OpenRouter: out of credit or over the key's limit. Using device voices.";
  }
  if (status === 403) return 'OpenRouter: request refused. Using device voices.';
  if (status === 429) return 'OpenRouter: too many requests. Using device voices.';
  if (status === 404 || (status === 400 && /model|not found|unavailable|does not exist/i.test(detail))) {
    return 'OpenRouter: model is no longer available. Using device voices.';
  }
  return 'OpenRouter: speech request failed. Using device voices.';
}

export class SpeechSynthesisError extends Error {
  constructor(
    message: string,
    readonly problem: string,
  ) {
    super(message);
  }
}

export class SpeechService {
  private readonly baseUrl: string;
  private lastProblem: string | null = null;
  private modelsCache: { at: number; models: Map<string, SpeechModelInfo> } | null = null;

  constructor(openRouterUrl?: string) {
    this.baseUrl = (openRouterUrl || DEFAULT_OPENROUTER_URL).replace(/\/+$/, '');
  }

  getProblem(): string | null {
    return this.lastProblem;
  }

  clearProblem(): void {
    this.lastProblem = null;
  }

  async loadConfig(db: ReverbDb, config: ServerConfig): Promise<StoredSpeechConfig | null> {
    const rows = await db
      .select()
      .from(aiKeys)
      .where(and(eq(aiKeys.scope, 'server'), eq(aiKeys.provider, 'openrouter')))
      .limit(1);
    if (rows.length === 0) return null;
    const row = rows[0];
    try {
      const apiKey = decryptSecret(
        { ciphertext: row.encryptedKey, iv: row.iv, authTag: row.authTag },
        config.keys.encryptionKey,
      );
      return {
        id: row.id,
        apiKey,
        keyTail: apiKey.slice(-4),
        model: row.model || DEFAULT_SPEECH_MODEL,
      };
    } catch {
      return null;
    }
  }

  async hasConfiguredKey(
    db: ReverbDb,
    config: ServerConfig,
    userVoice = '',
  ): Promise<{ configured: boolean; tag: string }> {
    const stored = await this.loadConfig(db, config);
    if (!stored) return { configured: false, tag: '' };
    return {
      configured: true,
      tag: speechConfigTag(stored.model, userVoice),
    };
  }

  async saveKey(db: ReverbDb, config: ServerConfig, apiKey: string, model: string): Promise<void> {
    const enc = encryptSecret(apiKey, config.keys.encryptionKey);
    const now = Date.now();
    const existing = await db
      .select({ id: aiKeys.id })
      .from(aiKeys)
      .where(and(eq(aiKeys.scope, 'server'), eq(aiKeys.provider, 'openrouter')))
      .limit(1);
    if (existing.length > 0) {
      await db
        .update(aiKeys)
        .set({
          model,
          encryptedKey: enc.ciphertext,
          iv: enc.iv,
          authTag: enc.authTag,
          updatedAt: now,
        })
        .where(eq(aiKeys.id, existing[0].id));
    } else {
      await db.insert(aiKeys).values({
        id: SERVER_KEY_ID,
        scope: 'server',
        userId: null,
        provider: 'openrouter',
        model,
        encryptedKey: enc.ciphertext,
        iv: enc.iv,
        authTag: enc.authTag,
        updatedAt: now,
      });
    }
    this.lastProblem = null;
  }

  async updateModel(db: ReverbDb, id: string, model: string, clearProblem: boolean): Promise<void> {
    await db
      .update(aiKeys)
      .set({ model, updatedAt: Date.now() })
      .where(eq(aiKeys.id, id));
    if (clearProblem) this.lastProblem = null;
  }

  async removeKey(db: ReverbDb): Promise<void> {
    await db.delete(aiKeys).where(and(eq(aiKeys.scope, 'server'), eq(aiKeys.provider, 'openrouter')));
    this.lastProblem = null;
  }

  async verifyKey(apiKey: string): Promise<{ ok: true } | { ok: false; status: 400 | 502; error: string }> {
    try {
      const res = await fetch(`${this.baseUrl}/key`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(META_TIMEOUT_MS),
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, status: 400, error: 'OpenRouter did not accept this key.' };
      }
      if (!res.ok) {
        return { ok: false, status: 502, error: 'Could not reach OpenRouter to check the key.' };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 502, error: 'Could not reach OpenRouter to check the key.' };
    }
  }

  async getModels(opts?: { forceRefresh?: boolean; timeoutMs?: number }): Promise<Map<string, SpeechModelInfo> | null> {
    const forceRefresh = opts?.forceRefresh ?? false;
    const timeoutMs = opts?.timeoutMs ?? META_TIMEOUT_MS;
    if (!forceRefresh && this.modelsCache && Date.now() - this.modelsCache.at < MODELS_CACHE_MS) {
      return this.modelsCache.models;
    }
    try {
      const res = await fetch(`${this.baseUrl}/audio/speech/models`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return this.modelsCache?.models ?? null;
      const raw = (await res.json()) as unknown;
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
          ? (raw as { data: unknown[] }).data
          : [];
      const map = new Map<string, SpeechModelInfo>();
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const m = item as {
          id?: unknown;
          output_modalities?: Array<{
            supported_parameters?: {
              voice?: { values?: unknown };
              response_format?: { values?: unknown };
            };
          }>;
        };
        if (typeof m.id !== 'string' || !m.id.trim()) continue;
        const mods = Array.isArray(m.output_modalities) ? m.output_modalities : [];
        const mod = mods.find((o) => o?.supported_parameters?.voice || o?.supported_parameters?.response_format) ?? mods[0];
        const params = mod?.supported_parameters;
        const voices = Array.isArray(params?.voice?.values)
          ? params.voice.values.filter((v): v is string => typeof v === 'string' && v.length > 0)
          : [];
        const formats = Array.isArray(params?.response_format?.values)
          ? params.response_format.values.filter((f): f is string => typeof f === 'string' && f.length > 0)
          : [];
        map.set(m.id, { id: m.id, voices, formats });
      }
      // Never cache an empty or broken list as a valid one.
      if (map.size === 0) return this.modelsCache?.models ?? null;
      this.modelsCache = { at: Date.now(), models: map };
      return map;
    } catch {
      return this.modelsCache?.models ?? null;
    }
  }

  async synthesize(opts: {
    apiKey: string;
    model: string;
    voice: string;
    input: string;
  }): Promise<{ audio: Buffer; contentType: 'audio/mpeg' | 'audio/wav' }> {
    const models = await this.getModels();
    const info = models?.get(opts.model);
    const format = chooseFormat(info?.formats ?? []);
    const voice = info
      ? info.voices.length > 0
        ? pickVoice(info.voices, opts.voice)
        : ''
      : opts.voice || (opts.model === DEFAULT_SPEECH_MODEL ? 'Kore' : '');
    const payload: Record<string, string> = {
      model: opts.model,
      input: opts.input,
      response_format: format,
    };
    if (voice) payload.voice = voice;

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/audio/speech`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SPEECH_TIMEOUT_MS),
      });
    } catch {
      const problem = describeFailure(null, '');
      this.lastProblem = problem;
      throw new SpeechSynthesisError('Speech synthesis request failed.', problem);
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      const problem = describeFailure(res.status, detail.slice(0, 500));
      this.lastProblem = problem;
      throw new SpeechSynthesisError('Speech synthesis request failed.', problem);
    }

    let raw: Buffer;
    try {
      raw = await readCappedBuffer(res, MAX_AUDIO_BYTES);
    } catch {
      const problem = describeFailure(502, '');
      this.lastProblem = problem;
      throw new SpeechSynthesisError('Speech response could not be read.', problem);
    }

    if (raw.length === 0) {
      const problem = describeFailure(502, '');
      this.lastProblem = problem;
      throw new SpeechSynthesisError('Empty audio response.', problem);
    }

    this.lastProblem = null;

    if (format === 'pcm') {
      const rate = parseSampleRate(res.headers.get('content-type'));
      return { audio: pcmToWav(raw, rate), contentType: 'audio/wav' };
    }
    if (format === 'wav') {
      return { audio: raw, contentType: 'audio/wav' };
    }
    return { audio: raw, contentType: 'audio/mpeg' };
  }
}
