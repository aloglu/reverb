import { speechTextTag } from '@reverb/shared';

/**
 * Text to speech playback for study cards and voice samples.
 *
 * Uses one shared Audio element unlocked on the first user tap so that
 * iOS Safari allows audio to start during a press-and-hold gesture.
 * Audio bytes are loaded with fetch() and played from an in-memory object URL
 * (avoiding Safari range-request double billing and enabling instant replays).
 * Card recordings also stay on this device, so they play at once after the app closes.
 */

export type SpeechState = 'idle' | 'loading' | 'playing';

export interface SpeechStatus {
  configured: boolean;
  tag: string;
}

export interface SpeechVoices {
  configured: boolean;
  voice: string;
  voices: string[];
  tag: string;
  sampleTag: string;
}

export interface SpeechAdminSettings {
  hasKey: boolean;
  keyTail: string | null;
  model: string;
  voice: string;
  voices: string[];
  problem: string | null;
  tag: string;
  sampleTag: string;
}

const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQQAAAAAAAAA';
const AI_FALLBACK_MS = 4000;
const DEVICE_START_TIMEOUT_MS = 4000;
const MAX_CACHED_CLIPS = 60;
const CLIP_STORE = 'reverb-speech-v1';
const MAX_STORED_CLIPS = 300;

type PitchAudio = HTMLAudioElement & { webkitPreservesPitch?: boolean };

let sharedAudio: PitchAudio | null = null;
let audioUnlocked = false;
let synthUnlocked = false;
let currentUtterance: SpeechSynthesisUtterance | null = null;
let activeToken = 0;
let activeStateCb: ((state: SpeechState) => void) | null = null;
let activeTimer: number | null = null;

// In-memory cache of fetched object URLs so replays (and slow replays) are instant.
const blobCache = new Map<string, string>();
// Deduplicate concurrent fetches for the same URL.
const inflightFetches = new Map<string, Promise<string | null>>();

function getAudio(): PitchAudio {
  if (!sharedAudio) {
    sharedAudio = new Audio() as PitchAudio;
    sharedAudio.preload = 'auto';
  }
  return sharedAudio;
}

function cacheClip(url: string, objectUrl: string) {
  if (blobCache.has(url)) {
    const old = blobCache.get(url)!;
    blobCache.delete(url);
    if (old !== objectUrl) URL.revokeObjectURL(old);
  }
  blobCache.set(url, objectUrl);
  while (blobCache.size > MAX_CACHED_CLIPS) {
    const oldestKey = blobCache.keys().next().value;
    if (!oldestKey) break;
    const oldUrl = blobCache.get(oldestKey)!;
    blobCache.delete(oldestKey);
    URL.revokeObjectURL(oldUrl);
  }
}

/** A new number after each sign-out: a recording that was asked for before it is not kept. */
let clipOwner = 0;
/** Recordings that this device does not have: a tap asks the server at once. */
const notStored = new Set<string>();

async function storedClip(url: string): Promise<Blob | null> {
  try {
    const kept = await (await caches.open(CLIP_STORE)).match(url);
    return kept ? await kept.blob() : null;
  } catch {
    // Private browsing or no storage: ask the server.
    return null;
  }
}

async function storeClip(url: string, blob: Blob, owner: number) {
  try {
    const store = await caches.open(CLIP_STORE);
    if (owner !== clipOwner) return;
    notStored.delete(url);
    await store.put(url, new Response(blob, { headers: { 'Content-Type': blob.type } }));
    // The oldest come first.
    const kept = await store.keys();
    for (const old of kept.slice(0, Math.max(0, kept.length - MAX_STORED_CLIPS))) await store.delete(old);
  } catch {
    // No room or no storage: the recording still plays.
  }
}

/** Sign-out: recordings of this person's cards leave the device. */
export function forgetClips() {
  clipOwner++;
  stopSpeech();
  for (const objectUrl of blobCache.values()) URL.revokeObjectURL(objectUrl);
  blobCache.clear();
  inflightFetches.clear();
  notStored.clear();
  if ('caches' in window) void caches.delete(CLIP_STORE).catch(() => {});
}

function clearActiveTimer() {
  if (activeTimer !== null) {
    window.clearTimeout(activeTimer);
    activeTimer = null;
  }
}

export function cardSpeechUrl(cardId: string, side: 'front' | 'back', tag: string, text: string): string {
  const v = `${tag}-${speechTextTag(text)}`;
  return `/api/speech/card/${encodeURIComponent(cardId)}/${side}?v=${encodeURIComponent(v)}`;
}

function unlockAudioElement(): void {
  if (audioUnlocked || typeof window === 'undefined') return;
  audioUnlocked = true;
  try {
    const audio = getAudio();
    if (!audio.paused && audio.src) return;
    audio.src = SILENT_WAV;
    const p = audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {
    // Ignore environments without media playback
  }
}

function unlockDeviceSynth(): void {
  if (synthUnlocked || typeof window === 'undefined') return;
  const synth = window.speechSynthesis;
  if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return;
  synthUnlocked = true;
  try {
    if (synth.speaking || synth.pending) return;
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    u.lang = 'en-US';
    synth.speak(u);
  } catch {
    // Ignore environments where speechSynthesis throws
  }
}

/**
 * Unlock the shared Audio element during a tap, so a later hold can start sound on iOS Safari.
 * Start the device voice early only when it is the only voice: iPhones keep all other sound
 * quiet while it runs and for a second or more after it (WebKit bug 278598), even at volume 0.
 */
export function unlockSpeechAudio(deviceVoiceOnly = false): void {
  unlockAudioElement();
  if (deviceVoiceOnly) unlockDeviceSynth();
}

/** Stop any active AI or device speech immediately and cancel pending playback. */
export function stopSpeech(): void {
  activeToken++;
  clearActiveTimer();
  const cb = activeStateCb;
  activeStateCb = null;
  currentUtterance = null;
  if (sharedAudio) {
    sharedAudio.onended = null;
    sharedAudio.onerror = null;
    try {
      sharedAudio.pause();
    } catch {
      // Ignore
    }
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis) {
    try {
      const synth = window.speechSynthesis;
      if (synth.speaking || synth.pending) synth.cancel();
    } catch {
      // Ignore
    }
  }
  cb?.('idle');
}

function speakWithDevice(
  text: string,
  rate: number,
  token: number,
  onState: (state: SpeechState) => void,
  onNoVoice: () => void,
): void {
  if (token !== activeToken) return;
  if (startDeviceVoice(text, rate, token, onState, onNoVoice)) return;
  activeStateCb = null;
  onState('idle');
  onNoVoice();
}

/** False when the phone does not let it start, because the last tap was too long ago. */
function startDeviceVoice(
  text: string,
  rate: number,
  token: number,
  onState: (state: SpeechState) => void,
  onNoVoice: () => void,
): boolean {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : undefined;
  if (!synth || typeof SpeechSynthesisUtterance === 'undefined') return false;
  try {
    if (synth.speaking || synth.pending) synth.cancel();
  } catch {
    // Ignore
  }
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'en-US';
  utterance.rate = rate;
  currentUtterance = utterance;
  synthUnlocked = true;
  onState('playing');

  clearActiveTimer();
  activeTimer = window.setTimeout(() => {
    if (token !== activeToken) return;
    if (synth.speaking) return;
    try {
      if (synth.speaking || synth.pending) synth.cancel();
    } catch {
      // Ignore
    }
    if (currentUtterance === utterance) currentUtterance = null;
    activeStateCb = null;
    onState('idle');
    onNoVoice();
  }, DEVICE_START_TIMEOUT_MS);

  utterance.onstart = () => {
    if (token === activeToken) clearActiveTimer();
  };
  utterance.onend = () => {
    if (token !== activeToken) return;
    clearActiveTimer();
    if (currentUtterance === utterance) currentUtterance = null;
    activeStateCb = null;
    onState('idle');
  };
  utterance.onerror = (e) => {
    if (token !== activeToken) return;
    clearActiveTimer();
    if (currentUtterance === utterance) currentUtterance = null;
    activeStateCb = null;
    onState('idle');
    if (e.error !== 'canceled' && e.error !== 'interrupted') {
      onNoVoice();
    }
  };
  try {
    synth.speak(utterance);
    if (synth.speaking || synth.pending) return true;
  } catch {
    // The same as a voice that does not start
  }
  clearActiveTimer();
  if (currentUtterance === utterance) currentUtterance = null;
  return false;
}

async function fetchAudioClip(url: string): Promise<string | null> {
  const cached = blobCache.get(url);
  if (cached) return cached;
  const inflight = inflightFetches.get(url);
  if (inflight) return inflight;

  const owner = clipOwner;
  const task = (async (): Promise<string | null> => {
    try {
      let blob = notStored.has(url) ? null : await storedClip(url);
      if (!blob) {
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) return null;
        const ct = res.headers.get('content-type') ?? '';
        if (!ct.toLowerCase().startsWith('audio/')) return null;
        blob = await res.blob();
        if (blob.size === 0) return null;
        void storeClip(url, blob, owner);
      }
      if (owner !== clipOwner) return null;
      const objectUrl = URL.createObjectURL(blob);
      cacheClip(url, objectUrl);
      return objectUrl;
    } catch {
      return null;
    } finally {
      if (owner === clipOwner) inflightFetches.delete(url);
    }
  })();

  inflightFetches.set(url, task);
  return task;
}

function playObjectUrl(
  objectUrl: string,
  rate: number,
  token: number,
  onState: (state: SpeechState) => void,
  onError: () => void,
): void {
  if (token !== activeToken) return;
  audioUnlocked = true;
  const audio = getAudio();
  audio.onended = () => {
    if (token !== activeToken) return;
    activeStateCb = null;
    onState('idle');
  };
  audio.onerror = () => {
    if (token !== activeToken) return;
    onError();
  };
  audio.src = objectUrl;
  audio.preservesPitch = true;
  audio.webkitPreservesPitch = true;
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
  onState('playing');
  const p = audio.play();
  if (p && typeof p.then === 'function') {
    p.then(() => {
      if (token === activeToken) {
        audio.preservesPitch = true;
        audio.webkitPreservesPitch = true;
        audio.playbackRate = rate;
      }
    }).catch((err: unknown) => {
      if (token !== activeToken) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      onError();
    });
  }
}

/** Take a recording that this device keeps into memory before the tap. Never asks the server. */
export async function readyClip(url: string): Promise<void> {
  if (blobCache.has(url)) return;
  const owner = clipOwner;
  const blob = await storedClip(url);
  if (!blob) notStored.add(url);
  if (blob && owner === clipOwner && !blobCache.has(url)) cacheClip(url, URL.createObjectURL(blob));
}

export function speakCard(opts: {
  cardId: string;
  side: 'front' | 'back';
  text: string;
  rate: number;
  configured: boolean;
  tag: string;
  onState: (state: SpeechState) => void;
  onNoVoice: () => void;
  /** The AI voice gave no audio. The voice or the model may have changed since the session began. */
  onAiFailed: () => void;
}): void {
  stopSpeech();
  const text = opts.text.trim();
  if (!text) return;

  const token = ++activeToken;
  activeStateCb = opts.onState;

  if (!opts.configured) {
    // Unlock Audio in this tap too; device speech itself unlocks speechSynthesis directly.
    unlockAudioElement();
    speakWithDevice(text, opts.rate, token, opts.onState, opts.onNoVoice);
    return;
  }

  const url = cardSpeechUrl(opts.cardId, opts.side, opts.tag, text);
  const cached = blobCache.get(url);
  if (cached) {
    // Not the device voice too: phones turn other sound down while it runs, even when it is silent.
    playObjectUrl(cached, opts.rate, token, opts.onState, () =>
      speakWithDevice(text, opts.rate, token, opts.onState, opts.onNoVoice),
    );
    return;
  }

  // Inside the tap, before the async fetch starts. If the fetch fails, iOS still counts the tap for the device voice.
  unlockSpeechAudio();

  opts.onState('loading');
  let fellBack = false;
  activeTimer = window.setTimeout(() => {
    if (token !== activeToken) return;
    fellBack = startDeviceVoice(text, opts.rate, token, opts.onState, opts.onNoVoice);
    // The recording can still come.
    if (!fellBack) opts.onState('loading');
  }, AI_FALLBACK_MS);

  void fetchAudioClip(url).then((objectUrl) => {
    if (!objectUrl) opts.onAiFailed();
    // Late arrival stays cached in blobCache for the next tap, but never plays now.
    if (fellBack || token !== activeToken) return;
    clearActiveTimer();
    if (!objectUrl) {
      speakWithDevice(text, opts.rate, token, opts.onState, opts.onNoVoice);
      return;
    }
    playObjectUrl(objectUrl, opts.rate, token, opts.onState, () =>
      speakWithDevice(text, opts.rate, token, opts.onState, opts.onNoVoice),
    );
  });
}

/** Play a voice sample for the current model and chosen voice. Returns any error message. */
export async function playVoiceSample(voice: string, sampleTag: string, onPlaybackError: () => void): Promise<string | null> {
  stopSpeech();
  const token = ++activeToken;
  const url = `/api/speech/sample?voice=${encodeURIComponent(voice)}&v=${encodeURIComponent(sampleTag)}`;
  const cached = blobCache.get(url);
  if (cached) {
    playObjectUrl(cached, 1, token, () => {}, onPlaybackError);
    return null;
  }

  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return typeof data?.error === 'string' ? data.error : 'Could not play sample.';
    }
    const blob = await res.blob();
    if (blob.size === 0) return 'Could not play sample.';
    if (token !== activeToken) return null;
    const objectUrl = URL.createObjectURL(blob);
    cacheClip(url, objectUrl);
    playObjectUrl(objectUrl, 1, token, () => {}, onPlaybackError);
    return null;
  } catch {
    return 'Could not reach the server.';
  }
}
