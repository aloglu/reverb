import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/api';
import { playVoiceSample, stopSpeech, unlockSpeechAudio, type SpeechAdminSettings, type SpeechStatus } from '../lib/speech';
import { rememberSpeechAdmin, rememberSpeechStatus, settingsData } from '../lib/settingsData';
import { Reveal } from './Field';
import { Select } from './Select';

interface SpeechSettingsProps {
  onStatusChange: (status: SpeechStatus) => void;
}

const DEFAULT_MODEL = 'google/gemini-3.8-flash-lite-tts';

export function SpeechSettings({ onStatusChange }: SpeechSettingsProps) {
  const cached = settingsData().speechAdmin;
  const [state, setState] = useState<SpeechAdminSettings>(
    () =>
      cached ?? {
        hasKey: false,
        keyTail: null,
        model: DEFAULT_MODEL,
        voice: '',
        voices: [],
        problem: null,
        tag: '',
      },
  );
  const [keyInput, setKeyInput] = useState('');
  const [keyError, setKeyError] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [removingKey, setRemovingKey] = useState(false);

  const [modelInput, setModelInput] = useState(() => cached?.model ?? DEFAULT_MODEL);
  const [modelError, setModelError] = useState('');
  const [savingModel, setSavingModel] = useState(false);

  const keyInputRef = useRef<HTMLInputElement>(null);
  const lastSavedKeyRef = useRef('');
  const pasteTimerRef = useRef<number | null>(null);

  function applySettings(next: SpeechAdminSettings) {
    setState(next);
    setModelInput(next.model);
    rememberSpeechAdmin(next);
    const nextStatus = { configured: next.hasKey, tag: next.tag };
    rememberSpeechStatus(nextStatus);
    onStatusChange(nextStatus);
  }

  useEffect(() => {
    let live = true;
    apiFetch<SpeechAdminSettings>('/api/speech/settings')
      .then((next) => {
        if (!live) return;
        setState(next);
        setModelInput((prev) => (modelError ? prev : next.model));
        rememberSpeechAdmin(next);
        const nextStatus = { configured: next.hasKey, tag: next.tag };
        rememberSpeechStatus(nextStatus);
        onStatusChange(nextStatus);
      })
      .catch(() => {});
    return () => {
      live = false;
      if (pasteTimerRef.current !== null) window.clearTimeout(pasteTimerRef.current);
      stopSpeech();
    };
  }, []);

  async function saveKey(rawValue?: string) {
    const candidate = (rawValue ?? keyInputRef.current?.value ?? keyInput).trim();
    if (!candidate || savingKey) return;
    if (candidate === lastSavedKeyRef.current) return;
    lastSavedKeyRef.current = candidate;
    setSavingKey(true);
    setKeyError('');
    try {
      const next = await apiFetch<SpeechAdminSettings>('/api/speech/key', {
        method: 'PUT',
        body: JSON.stringify({ apiKey: candidate }),
      });
      setKeyInput('');
      setModelError('');
      lastSavedKeyRef.current = '';
      applySettings(next);
    } catch (err) {
      lastSavedKeyRef.current = '';
      setKeyError(err instanceof Error ? err.message : 'OpenRouter did not accept this key.');
    } finally {
      setSavingKey(false);
    }
  }

  async function handleRemoveKey() {
    if (removingKey) return;
    stopSpeech();
    setRemovingKey(true);
    setKeyError('');
    setModelError('');
    try {
      const next = await apiFetch<SpeechAdminSettings>('/api/speech/key', {
        method: 'DELETE',
      });
      setKeyInput('');
      lastSavedKeyRef.current = '';
      applySettings(next);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : 'Could not remove the key.');
    } finally {
      setRemovingKey(false);
    }
  }

  async function saveModel() {
    const trimmed = modelInput.trim();
    setModelInput(trimmed);
    if (!trimmed || trimmed === state.model) {
      setModelError('');
      if (!trimmed) setModelInput(state.model);
      return;
    }
    if (savingModel) return;
    setSavingModel(true);
    try {
      const next = await apiFetch<SpeechAdminSettings>('/api/speech/settings', {
        method: 'PATCH',
        body: JSON.stringify({ model: trimmed }),
      });
      setModelError('');
      stopSpeech();
      applySettings(next);
    } catch (err) {
      setModelError(
        err instanceof Error ? err.message : 'OpenRouter has no speech model with this name. Still using the last one.',
      );
    } finally {
      setSavingModel(false);
    }
  }

  async function handleVoiceChange(nextVoice: string) {
    if (!state.hasKey || state.voices.length === 0) return;
    unlockSpeechAudio();
    setState((prev) => ({ ...prev, voice: nextVoice }));
    try {
      const next = await apiFetch<SpeechAdminSettings>('/api/speech/settings', {
        method: 'PATCH',
        body: JSON.stringify({ voice: nextVoice }),
      });
      applySettings(next);
      const sampleErr = await playVoiceSample(next.voice, next.tag);
      if (sampleErr) {
        // Refresh problem line from server after a sample failure.
        apiFetch<SpeechAdminSettings>('/api/speech/settings')
          .then((fresh) => applySettings(fresh))
          .catch(() => {});
      }
    } catch {
      // Reload saved state if voice update failed.
      apiFetch<SpeechAdminSettings>('/api/speech/settings')
        .then((fresh) => applySettings(fresh))
        .catch(() => {});
    }
  }

  const hasVoices = state.voices.length > 0;
  const voiceOptions = hasVoices
    ? state.voices.map((v) => ({ value: v, label: v }))
    : [{ value: 'default', label: 'Default' }];

  return (
    <section className="settings-section" id="settings-speech">
      <h2 className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
        Text to Speech
      </h2>
      <div className="lib-settings overflow-hidden">
        <div className="notification-row speech-key-row">
          {state.hasKey ? (
            <>
              <span>OpenRouter Key</span>
              <span className="speech-key-saved">
                <b>••••{state.keyTail ?? ''}</b>
                <button
                  type="button"
                  className="t-btn"
                  disabled={removingKey}
                  onClick={() => void handleRemoveKey()}
                >
                  Remove
                </button>
              </span>
            </>
          ) : (
            <>
              <label htmlFor="speech-key">OpenRouter Key</label>
              <input
                ref={keyInputRef}
                id="speech-key"
                className="t-input setting-control key-mask"
                type="text"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Paste key"
                data-1p-ignore=""
                data-lpignore="true"
                value={keyInput}
                disabled={savingKey}
                aria-invalid={Boolean(keyError)}
                aria-describedby={keyError ? 'speech-key-error' : undefined}
                onChange={(e) => {
                  setKeyInput(e.target.value);
                  if (keyError) setKeyError('');
                }}
                onPaste={() => {
                  if (pasteTimerRef.current !== null) window.clearTimeout(pasteTimerRef.current);
                  pasteTimerRef.current = window.setTimeout(() => {
                    pasteTimerRef.current = null;
                    void saveKey();
                  }, 0);
                }}
                onBlur={() => void saveKey()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </>
          )}
        </div>

        <Reveal open={Boolean(keyError)}>
          <p id="speech-key-error" className="draft-status px-4 pb-3" role="status">
            {keyError}
          </p>
        </Reveal>

        <Reveal open={!state.hasKey}>
          <p className="draft-status px-4 pb-3">Without a key, each device uses its own voice.</p>
        </Reveal>

        <Reveal open={state.hasKey}>
          <div className="speech-model-row">
            <label htmlFor="speech-model">Model</label>
            <div>
              <input
                id="speech-model"
                className="t-input"
                type="text"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={modelInput}
                disabled={savingModel}
                aria-invalid={Boolean(modelError)}
                aria-describedby={modelError ? 'speech-model-error' : undefined}
                onChange={(e) => setModelInput(e.target.value)}
                onBlur={() => void saveModel()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
              <Reveal open={Boolean(modelError)}>
                <p id="speech-model-error" className="draft-status speech-model-error" role="status">
                  {modelError}
                </p>
              </Reveal>
            </div>
          </div>

          <div className="notification-row">
            <span>Voice</span>
            <Select
              ariaLabel="Voice"
              value={hasVoices ? state.voice : 'default'}
              options={voiceOptions}
              disabled={!hasVoices}
              onChange={(v) => void handleVoiceChange(v)}
            />
          </div>

          <Reveal open={Boolean(state.problem)}>
            <p className="draft-status speech-problem" role="status">
              {state.problem}
            </p>
          </Reveal>
        </Reveal>
      </div>
    </section>
  );
}
