import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { spokenCardText } from '@reverb/shared';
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
  SpeechSynthesisError,
  speechConfigTag,
} from '../services/speech.js';

const keySchema = z.object({
  apiKey: z.string().trim().min(1).max(500),
});

const settingsPatchSchema = z.object({
  model: z.string().trim().min(1).max(200).optional(),
  voice: z.string().trim().max(120).optional(),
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

  // Any signed-in user can check whether an AI voice is configured (never sees the key).
  app.get('/status', async (c) => {
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);
    const status = await service.hasConfiguredKey(db, config);
    c.header('Cache-Control', 'no-store');
    return c.json(status);
  });

  // Audio for one side of a card owned by the signed-in user.
  app.get('/card/:cardId/:side', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = await getSessionUser(c, db, config);
    if (!session) return c.json({ error: 'Unauthorized' }, 401);

    const side = c.req.param('side');
    if (side !== 'front' && side !== 'back') {
      return c.json({ error: 'Invalid side.' }, 400);
    }

    const wait = limit.hit(session.user.id);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return c.json({ error: 'Too many speech requests. Try again shortly.' }, 429);
    }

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

    try {
      const { audio, contentType } = await service.synthesize({
        apiKey: stored.apiKey,
        model: stored.model,
        voice: stored.voice,
        input: text,
      });
      return new Response(new Uint8Array(audio), {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(audio.length),
          'Cache-Control': 'private, max-age=604800, immutable',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      if (err instanceof SpeechSynthesisError) {
        return c.json({ error: 'Could not generate speech.' }, 502);
      }
      return c.json({ error: 'Could not generate speech.' }, 502);
    }
  });

  // ---- Admin-only speech settings & voice samples ----

  async function requireAdmin(c: Context) {
    const session = await getSessionUser(c, db, config);
    if (!session) return { error: c.json({ error: 'Unauthorized' }, 401) };
    if (session.user.role !== 'admin') return { error: c.json({ error: 'Admin access required.' }, 403) };
    return { session };
  }

  async function buildAdminPayload(modelsTimeoutMs?: number) {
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
      };
    }
    const models = await service.getModels({ timeoutMs: modelsTimeoutMs });
    if (!models) {
      // Models list couldn't be loaded in time: show the saved voice instead of a disabled "Default".
      return {
        hasKey: true,
        keyTail: stored.keyTail,
        model: stored.model,
        voice: stored.voice,
        voices: stored.voice ? [stored.voice] : [],
        problem: service.getProblem(),
        tag: speechConfigTag(stored.model, stored.voice),
      };
    }
    const info = models.get(stored.model);
    const voices = info ? info.voices : stored.voice ? [stored.voice] : [];
    return {
      hasKey: true,
      keyTail: stored.keyTail,
      model: stored.model,
      voice: voices.length > 0 ? (voices.includes(stored.voice) ? stored.voice : pickVoice(voices, stored.voice)) : '',
      voices,
      problem: service.getProblem(),
      tag: speechConfigTag(stored.model, stored.voice),
    };
  }

  app.get('/settings', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload(2000));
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
    const models = await service.getModels();
    const info = models?.get(model);
    let voice = existing?.voice ?? '';
    if (info) {
      voice = pickVoice(info.voices, voice);
    } else if (!voice && model === DEFAULT_SPEECH_MODEL) {
      voice = 'Kore';
    }

    await service.saveKey(db, config, parsed.data.apiKey, model, voice);
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload());
  });

  app.delete('/key', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    await service.removeKey(db);
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload());
  });

  app.patch('/settings', async (c) => {
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;
    const stored = await service.loadConfig(db, config);
    if (!stored) return c.json({ error: 'Add an OpenRouter key first.' }, 400);

    const parsed = settingsPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || (parsed.data.model === undefined && parsed.data.voice === undefined)) {
      return c.json({ error: 'Nothing to update.' }, 400);
    }

    let nextModel = stored.model;
    let nextVoice = stored.voice;
    let clearProblem = false;

    if (parsed.data.model !== undefined) {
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
      nextModel = info.id;
      nextVoice = pickVoice(info.voices, stored.voice);
      clearProblem = true;
    } else if (parsed.data.voice !== undefined) {
      const models = await service.getModels();
      if (!models) {
        return c.json({ error: 'Could not reach OpenRouter to check voices.' }, 502);
      }
      const info = models.get(stored.model);
      const voices = info?.voices ?? [];
      if (voices.length === 0) {
        nextVoice = '';
      } else {
        if (!voices.includes(parsed.data.voice)) {
          return c.json({ error: 'That voice is not available for this model.' }, 400);
        }
        nextVoice = parsed.data.voice;
      }
    }

    await service.updateModelVoice(db, stored.id, nextModel, nextVoice, clearProblem);
    c.header('Cache-Control', 'no-store');
    return c.json(await buildAdminPayload());
  });

  app.get('/sample', async (c) => {
    c.header('Cache-Control', 'no-store');
    const auth = await requireAdmin(c);
    if ('error' in auth) return auth.error;

    const wait = limit.hit(auth.session.user.id);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      return c.json({ error: 'Too many speech requests. Try again shortly.' }, 429);
    }

    const stored = await service.loadConfig(db, config);
    if (!stored) return c.json({ error: 'Add an OpenRouter key first.' }, 400);

    const requestedVoice = c.req.query('voice')?.trim();
    const models = await service.getModels();
    let voice = stored.voice;
    if (models) {
      const info = models.get(stored.model);
      const voices = info?.voices ?? [];
      if (voices.length === 0) {
        voice = '';
      } else if (requestedVoice !== undefined) {
        if (!voices.includes(requestedVoice)) {
          return c.json({ error: 'That voice is not available for this model.' }, 400);
        }
        voice = requestedVoice;
      }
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
      return c.json({ error: service.getProblem() ?? 'Could not generate sample.' }, 502);
    }
  });

  return app;
}
