import type { SoundPack } from '@reverb/shared';

let audioCtx: AudioContext | null = null;
let currentPack: SoundPack = 'paper';

export function setSoundPack(pack: SoundPack): void {
  currentPack = pack;
}

export function setSoundEnabled(value: boolean): void {
  currentPack = value ? (currentPack === 'off' ? 'paper' : currentPack) : 'off';
}

function getAudio(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

export function playClick(freq = 340, dur = 0.032, overridePack?: SoundPack): void {
  const pack = overridePack ?? currentPack;
  if (pack === 'off') return;
  try {
    const ctx = getAudio();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (pack === 'chime') {
      // Delicate, airy glass bell harmonic (light, soothing, zero thump)
      const base = Math.min(1320, Math.max(760, freq * 2.4));
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const gain = ctx.createGain();
      osc1.type = 'sine';
      osc2.type = 'sine';
      osc1.frequency.setValueAtTime(base, now);
      osc2.frequency.setValueAtTime(base * 1.5, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.038, now + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.14);
      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(ctx.destination);
      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.15);
      osc2.stop(now + 0.15);
      return;
    }

    if (pack === 'droplet') {
      // Soft, delicate upward water-drop / silk ping
      const base = Math.min(980, Math.max(540, freq * 1.9));
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(base * 0.85, now);
      osc.frequency.exponentialRampToValueAtTime(base * 1.32, now + 0.055);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.045, now + 0.005);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.075);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.08);
      return;
    }

    if (pack === 'mechanical') {
      // Crisp high-Q switch click + short housing bottom-out
      const len = Math.floor(ctx.sampleRate * 0.018);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.exp((-i / len) * 6);
      }
      const noise = ctx.createBufferSource();
      noise.buffer = buf;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = Math.min(3600, Math.max(1800, freq * 6));
      bp.Q.value = 3.2;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.14, now);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.018);
      noise.connect(bp);
      bp.connect(ng);
      ng.connect(ctx.destination);
      noise.start(now);

      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(freq * 1.6, now);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.5, now + 0.014);
      og.gain.setValueAtTime(0.03, now);
      og.gain.exponentialRampToValueAtTime(0.001, now + 0.014);
      osc.connect(og);
      og.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.016);
      return;
    }

    if (pack === 'wood') {
      // Warm damped wooden marimba/tap click
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      const base = Math.max(180, freq * 0.65);
      osc.frequency.setValueAtTime(base * 1.25, now);
      osc.frequency.exponentialRampToValueAtTime(base * 0.72, now + 0.045);
      gain.gain.setValueAtTime(0.085, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.052);
      return;
    }

    // Default: Paper soft triangle click
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, now);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.45, now + dur);
    gain.gain.setValueAtTime(0.055, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur);
  } catch {
    // Ignore audio errors on locked contexts
  }
}

export function playPaperFlip(overridePack?: SoundPack): void {
  const pack = overridePack ?? currentPack;
  if (pack === 'off') return;
  try {
    const ctx = getAudio();
    if (!ctx) return;
    const now = ctx.currentTime;

    if (pack === 'chime') {
      // Soft two-note ascending crystalline shimmer
      const notes = [880, 1174.66];
      notes.forEach((n, idx) => {
        const start = now + idx * 0.04;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(n, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.linearRampToValueAtTime(0.032, start + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.0008, start + 0.18);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.19);
      });
      return;
    }

    if (pack === 'droplet') {
      // Gentle airy double droplet
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(620, now);
      osc.frequency.exponentialRampToValueAtTime(1040, now + 0.07);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.042, now + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.1);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.11);
      return;
    }

    if (pack === 'mechanical') {
      // Snappy double-tick card turn
      playClick(460, 0.02, 'mechanical');
      window.setTimeout(() => playClick(310, 0.02, 'mechanical'), 45);
      return;
    }

    if (pack === 'wood') {
      // Soft low-pitched hollow wood knock
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(240, now);
      osc.frequency.exponentialRampToValueAtTime(115, now + 0.065);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.075);
      return;
    }

    // Default: Paper brush swish
    const len = Math.floor(ctx.sampleRate * 0.06);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.sin((i / len) * Math.PI) * 0.3;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1450;
    filter.Q.value = 0.9;
    const gain = ctx.createGain();
    gain.gain.value = 0.13;
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
  } catch {
    // Ignore audio errors
  }
}
