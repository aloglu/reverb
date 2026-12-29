import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { speechTextTag, spokenCardText } from '@reverb/shared';
import type { ReverbDb } from '../db/client.js';
import { cards } from '../db/schema.js';
import type { ServerConfig } from '../env.js';
import { getSessionUser } from '../auth/session.js';
import { RateLimiter } from '../services/rateLimit.js';
import {
  DEFAULT_SPEECH_MODEL,
  pickVoice,
  SAMPLE_SPEECH_TEXT,
  SpeechService,
  speechConfigTag,
  speechSampleTag,
  type StoredSpeechConfig,
} from '../services/speech.js';

const keySchema = z.object({
  apiKey: z.string().trim().min(1).max(500),
});

const settingsPatchSchema = z.object({
  model: z.string().trim().min(1).max(200),
});

export function createSpeechRoutes(
  db: ReverbDb,
  config: ServerConfig,
  opts?: { openRouterUrl?: string; speechLimit?: RateLimiter },
) {
  const app = new Hono();
  const service = new SpeechService(opts?.openRouterUrl);
  // 60 speech requests per minute per signed-in user.
  const limit = opts?.speechLimit ?? new RateLimiter(60, 60 * 1000);

  function checkLimit(c: Context, userId: string) {
    const wait = limit.hit(userId);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return c.json({ error: 'Too many speech requests. Try again shortly.' }, 429);
    }
  }

  async function resolveVoices(stored: StoredSpeechConfig, userVoice: string, modelsTimeoutMs?: number) {
    const fallbackVoice = userVoice || (stored.model === DEFAULT_SPEECH_MODEL ? 'Kore' : '');
    const models = await service.getModels({ timeoutMs: modelsTimeoutMs });
    if (!models) {
      // Models list couldn't be loaded in time: keep the user's voice instead of a disabled "Default".
      return {
        voice: fallbackVoice,
        voices: fallbackVoice ? [fallbackVoice] : [],
        tag: speechConfigTag(stored.model, userVoice),
        sampleTag: speechSampleTag(stored.model),
      };
    }
    const info = models.get(stored.model);
    const voices = info ? info.voices : fallbackVoice ? [fallbackVoice] : [];
    return {
      voice: voices.length > 0 ? pickVoice(voices, userVoice) : '',
      voices,
      tag: speechConfigTag(stored.model, userVoice),
      sampleTag: speechSampleTag(stored.model),
    };
  }

  // Any signed-in user can check whether an AI voice is configured (no OpenRouter call, never sees the key).
  app.get('/status', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const status = await service.hasConfiguredKey(db, config, session.user.preferences.speechVoice);
    c.header('Cache-Control', 'no-store');
    return c.json(status);
  });

  // Any signed-in user can list the current model's voices for Settings (never sees key, tail, model or problem).
  app.get('/voices', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    c.header('Cache-Control', 'no-store');
    const limited = checkLimit(c, session.user.id);
    if (limited) return limited;
    const stored = await service.loadConfig(db, config);
    if (!stored) {
      return c.json({
        configured: false,
        voice: '',
        voices: [] as string[],
        tag: '',
        sampleTag: '',
      });
    }
    return c.json({
      configured: true,
      ...(await resolveVoices(stored, session.user.preferences.speechVoice, 2000)),
    });
  });

  // Audio for one side of a card owned by the signed-in user.
  app.get('/card/:cardId/:side', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    if (!session.user.preferences.textToSpeech) return c.json({ error: 'Text to speech is off.' }, 403);

    const side = c.req.param('side');
    if (side !== 'front' && side !== 'back') {
      return c.json({ error: 'Invalid side.' }, 400);
    }

    const limited = checkLimit(c, session.user.id);
    if (limited) return limited;

    const cardId = c.req.param('cardId');
    const found = await db
      .select({
        id: cards.id,
        cardType: cards.cardType,
        front: cards.front,
        back: cards.back,
      })
      .from(cards)
      .where(and(eq(cards.id, cardId), eq(cards.userId, session.user.id)))
      .limit(1);
    if (found.length === 0) {
      return c.json({ error: 'Card not found.' }, 404);
    }

    const text = spokenCardText(found[0], side);
    if (!text) {
      return c.json({ error: 'This side has no text to read.' }, 400);
    }

    const stored = await service.loadConfig(db, config);
    if (!stored) {
      return c.json({ error: 'Speech voice is not configured.' }, 503);
    }

    // A card, voice or model can change after the queue loads. Never cache the new audio at the old URL.
    const version = c.req.query('v');
    const tag = speechConfigTag(stored.model, session.user.preferences.speechVoice);
    if (version !== undefined && version !== `${tag}-${speechTextTag(text)}`) {
      return c.json({ error: 'Card or voice changed.' }, 409);
    }

    try {
      const { audio, contentType } = await service.synthesize({
        apiKey: stored.apiKey,
        model: stored.model,
        voice: session.user.preferences.speechVoice,
        input: text,
      });
      return new Response(new Uint8Array(audio), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(audio.length),
          // The app keeps recordings itself, and removes them at sign-out.
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return c.json({ error: 'Could not generate speech.' }, 502);
    }
  });

  // Voice sample for any signed-in user: fixed sentence, validated voice, shared rate limit.
  app.get('/sample', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const limited = checkLimit(c, session.user.id);
    if (limited) return limited;

    const isAdmin = session.user.role === 'admin';
    const stored = await service.loadConfig(db, config);
    if (!stored) {
      return c.json({ error: isAdmin ? 'Add an OpenRouter key first.' : 'Speech voice is not configured.' }, 400);
    }

    const version = c.req.query('v');
    if (version !== undefined && version !== speechSampleTag(stored.model)) {
      return c.json({ error: 'Could not play sample.' }, 409);
    }
    const requestedVoice = c.req.query('voice')?.trim();
    const models = await service.getModels();
    if (!models) {
      return c.json(
        { error: isAdmin ? 'Could not reach OpenRouter to check voices.' : 'Could not play sample.' },
        502,
      );
    }

    const info = models.get(stored.model);
    const voices = info?.voices ?? [];
    let voice = '';
    if (voices.length === 0) {
      if (requestedVoice) {
        return c.json({ error: 'That voice is not available for this model.' }, 400);
      }
    } else if (requestedVoice !== undefined) {
      if (!voices.includes(requestedVoice)) {
        return c.json({ error: 'That voice is not available for this model.' }, 400);
      }
      voice = requestedVoice;
    } else {
      voice = pickVoice(voices, session.user.preferences.speechVoice);
    }

    try {
      const { audio, contentType } = await service.synthesize({
        apiKey: stored.apiKey,
        model: stored.model,
        voice,
        input: SAMPLE_SPEECH_TEXT,
      });
      return new Response(new Uint8Array(audio), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(audio.length),
          'Cache-Control': 'private, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch {
      return c.json(
        { error: isAdmin ? (service.getProblem() ?? 'Could not generate sample.') : 'Could not play sample.' },
        502,
      );
    }
  });

  // ---- Admin-only speech settings ----

  async function requireAdmin(c: Context) {
    const session = await getSessionUser(c, db, config);
    if (!session) return { error: c.json({ error: 'Unauthorized' }, 401) };
    if (session.user.role !== 'admin') return { error: c.json({ error: 'Admin access required.' }, 403) };
    return { session };
  }

  async function buildAdminPayload(userVoice: string, modelsTimeoutMs?: number) {
    const stored = await service.loadConfig(db, config);
    if (!stored) {
      return {
        hasKey: false,
        keyTail: null as string | null,
        model: DEFAULT_SPEECH_MODEL,
        voice: '',
        voices: [] as string[],
        problem: null as string | null,
        tag: '',
        sampleTag: '',
      };
    }
    return {
      hasKey: true,
      keyTail: stored.keyTail,
      model: stored.model,
      problem: service.getProblem(),
      ...(await resolveVoices(stored, userVoice, modelsTimeoutMs)),
    };
  }

  app.get('/settings', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload(auth.session.user.preferences.speechVoice, 2000));
  });

  app.put('/key', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    const parsed = keySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Paste a valid OpenRouter key.' }, 400);

    const check = await service.verifyKey(parsed.data.apiKey);
    if (!check.ok) {
      return c.json({ error: check.error }, check.status);
    }

    const existing = await service.loadConfig(db, config);
    const model = existing?.model || DEFAULT_SPEECH_MODEL;

    await service.saveKey(db, config, parsed.data.apiKey, model);
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload(auth.session.user.preferences.speechVoice));
  });

  app.delete('/key', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    await service.removeKey(db);
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload(auth.session.user.preferences.speechVoice));
  });

  app.patch('/settings', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    const stored = await service.loadConfig(db, config);
    if (!stored) return c.json({ error: 'Add an OpenRouter key first.' }, 400);

    const parsed = settingsPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: 'Nothing to update.' }, 400);
    }

    let models = await service.getModels();
    let info = models?.get(parsed.data.model);
    if (!info) {
      models = await service.getModels({ forceRefresh: true });
      info = models?.get(parsed.data.model);
    }
    if (!models) {
      return c.json({ error: 'Could not reach OpenRouter to check the model.' }, 502);
    }
    if (!info) {
      return c.json({ error: 'OpenRouter has no speech model with this name. Still using the last one.' }, 400);
    }

    await service.updateModel(db, stored.id, info.id, true);
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload(auth.session.user.preferences.speechVoice));
  });

  return app;
}
