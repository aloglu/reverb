import { useEffect, useRef, useState } from 'react';
import type { UserPreferences } from '@reverb/shared';
import { apiFetch } from '../lib/api';
import {
  playVoiceSample,
  stopSpeech,
  unlockSpeechAudio,
  type SpeechAdminSettings,
  type SpeechVoices,
} from '../lib/speech';
import {
  rememberSpeechAdmin,
  trackSpeechSave,
  rememberSpeechVoices,
  settingsData,
} from '../lib/settingsData';
import { Reveal } from './Field';
import { SheetModal } from './ModalPortal';
import { Select } from './Select';
import { LABEL, Swap } from './Swap';

interface SpeechSettingsProps {
  refresh: boolean;
  isAdmin: boolean;
  enabled: boolean;
  speechVoice: string;
  onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
}

const DEFAULT_MODEL = 'google/gemini-3.8-flash-lite-tts';

export function SpeechSettings({ refresh, isAdmin, enabled, speechVoice, onUpdatePreferences }: SpeechSettingsProps) {
  const cachedAdmin = settingsData().speechAdmin;
  const cachedVoices = settingsData().speechVoices;

  const [adminState, setAdminState] = useState<SpeechAdminSettings>(
    () =>
      cachedAdmin ?? {
        hasKey: false,
        keyTail: null,
        model: DEFAULT_MODEL,
        voice: '',
        voices: [],
        problem: null,
        tag: '',
        sampleTag: '',
      },
  );
  const [voiceState, setVoiceState] = useState<SpeechVoices>(
    () =>
      cachedVoices ?? {
        configured: false,
        voice: '',
        voices: [],
        tag: '',
        sampleTag: '',
      },
  );

  const [keyInput, setKeyInput] = useState('');
  const [keyError, setKeyError] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [removingKey, setRemovingKey] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // The result of Remove Key. The page changes when the popup is gone, not behind it.
  const afterRemove = useRef<(() => void) | null>(null);

  const [modelInput, setModelInput] = useState(() => cachedAdmin?.model ?? DEFAULT_MODEL);
  const [modelError, setModelError] = useState('');
  const [savingModel, setSavingModel] = useState(false);

  const [sampleError, setSampleError] = useState('');
  const editingModel = useRef(false);

  const keyInputRef = useRef<HTMLInputElement>(null);
  const lastSavedKeyRef = useRef('');
  const hasKeyRef = useRef(adminState.hasKey);
  const pasteTimerRef = useRef<number | null>(null);
  const sampleReqRef = useRef(0);
  const adminReqRef = useRef(0);
  const mountedRef = useRef(true);

  function applyAdminSettings(next: SpeechAdminSettings, syncModelInput = true) {
    hasKeyRef.current = next.hasKey;
    setAdminState(next);
    if (syncModelInput) setModelInput(next.model);
    rememberSpeechAdmin(next);
  }

  function applyVoiceState(next: SpeechVoices) {
    setVoiceState(next);
    rememberSpeechVoices(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    const req = ++adminReqRef.current;
    async function reload() {
      const cache = settingsData();
      if (cache.speechSave) await cache.speechSave;
      if (!mountedRef.current || req !== adminReqRef.current || cache !== settingsData()) return;
      if (isAdmin) {
        const next = await apiFetch<SpeechAdminSettings>('/api/speech/settings');
        if (mountedRef.current && req === adminReqRef.current) applyAdminSettings(next, !editingModel.current);
      } else {
        const next = await apiFetch<SpeechVoices>('/api/speech/voices');
        if (mountedRef.current && req === adminReqRef.current) applyVoiceState(next);
      }
    }
    if (refresh) void reload().catch(() => {});
    return () => {
      mountedRef.current = false;
      if (pasteTimerRef.current !== null) window.clearTimeout(pasteTimerRef.current);
      stopSpeech();
    };
  }, [isAdmin, refresh]);

  async function saveKey(rawValue?: string) {
    const candidate = (rawValue ?? keyInputRef.current?.value ?? keyInput).trim();
    // With a key saved, the field is only on its way out.
    if (!candidate || savingKey || hasKeyRef.current) return;
    if (candidate === lastSavedKeyRef.current) return;
    lastSavedKeyRef.current = candidate;
    const req = ++adminReqRef.current;
    setSavingKey(true);
    setKeyError('');
    try {
      const next = await trackSpeechSave(apiFetch<SpeechAdminSettings>('/api/speech/key', {
        method: 'PUT',
        body: JSON.stringify({ apiKey: candidate }),
      }));
      if (!mountedRef.current || req !== adminReqRef.current) return;
      setKeyInput('');
      setModelError('');
      setSampleError('');
      lastSavedKeyRef.current = '';
      applyAdminSettings(next);
    } catch (err) {
      lastSavedKeyRef.current = '';
      if (mountedRef.current && req === adminReqRef.current) {
        setKeyError(err instanceof Error ? err.message : 'OpenRouter did not accept this key.');
      }
    } finally {
      if (mountedRef.current) setSavingKey(false);
    }
  }

  async function handleRemoveKey() {
    if (removingKey) return;
    sampleReqRef.current++;
    stopSpeech();
    const req = ++adminReqRef.current;
    setRemovingKey(true);
    try {
      const next = await trackSpeechSave(apiFetch<SpeechAdminSettings>('/api/speech/key', {
        method: 'DELETE',
      }));
      if (!mountedRef.current || req !== adminReqRef.current) return;
      rememberSpeechAdmin(next);
      afterRemove.current = () => {
        if (req !== adminReqRef.current) return;
        setKeyInput('');
        setKeyError('');
        setModelError('');
        setSampleError('');
        lastSavedKeyRef.current = '';
        applyAdminSettings(next);
      };
    } catch (err) {
      if (mountedRef.current && req === adminReqRef.current) {
        const message = err instanceof Error ? err.message : 'Could not remove the key.';
        afterRemove.current = () => setKeyError(message);
      }
    } finally {
      if (mountedRef.current) {
        setRemovingKey(false);
        setConfirmRemove(false);
      }
    }
  }

  async function saveModel() {
    const trimmed = modelInput.trim();
    setModelInput(trimmed);
    if (!trimmed || trimmed === adminState.model) {
      setModelError('');
      if (!trimmed) setModelInput(adminState.model);
      return;
    }
    if (savingModel) return;
    const req = ++adminReqRef.current;
    sampleReqRef.current++;
    stopSpeech();
    setSavingModel(true);
    try {
      const next = await trackSpeechSave(apiFetch<SpeechAdminSettings>('/api/speech/settings', {
        method: 'PATCH',
        body: JSON.stringify({ model: trimmed }),
      }));
      if (!mountedRef.current || req !== adminReqRef.current) return;
      setModelError('');
      setSampleError('');
      applyAdminSettings(next);
    } catch (err) {
      if (mountedRef.current && req === adminReqRef.current) {
        setModelError(
          err instanceof Error ? err.message : 'OpenRouter has no speech model with this name. Still using the last one.',
        );
      }
    } finally {
      if (mountedRef.current) setSavingModel(false);
    }
  }

  const hasKey = isAdmin ? adminState.hasKey : voiceState.configured;
  const voices = isAdmin ? adminState.voices : voiceState.voices;
  const serverVoice = isAdmin ? adminState.voice : voiceState.voice;
  const sampleTag = isAdmin ? adminState.sampleTag : voiceState.sampleTag;
  const hasVoices = voices.length > 0;
  const selectedVoice = hasVoices
    ? speechVoice && voices.includes(speechVoice)
      ? speechVoice
      : serverVoice || voices[0]
    : 'default';

  async function handleVoiceChange(nextVoice: string) {
    if (!hasKey || !hasVoices) return;
    // Unlock audio synchronously inside the user gesture for iPhone Safari.
    unlockSpeechAudio();
    setSampleError('');
    const seq = ++sampleReqRef.current;

    const prefTask = trackSpeechSave(onUpdatePreferences({ speechVoice: nextVoice }));
    const sampleTask = playVoiceSample(nextVoice, sampleTag, () => {
      if (mountedRef.current && seq === sampleReqRef.current) setSampleError('Could not play sample.');
    });
    const [, sampleErr] = await Promise.all([prefTask, sampleTask]);

    if (!mountedRef.current || seq !== sampleReqRef.current) return;
    if (sampleErr) {
      if (isAdmin) {
        const req = adminReqRef.current;
        apiFetch<SpeechAdminSettings>('/api/speech/settings')
          .then((fresh) => {
            if (!mountedRef.current || req !== adminReqRef.current || seq !== sampleReqRef.current) return;
            applyAdminSettings(fresh, false);
            if (!fresh.problem) setSampleError(sampleErr);
          })
          .catch(() => {
            if (mountedRef.current && seq === sampleReqRef.current) setSampleError(sampleErr);
          });
      } else {
        setSampleError(sampleErr);
      }
    } else if (isAdmin && adminState.problem) {
      const req = adminReqRef.current;
      apiFetch<SpeechAdminSettings>('/api/speech/settings')
        .then((fresh) => {
          if (mountedRef.current && req === adminReqRef.current && seq === sampleReqRef.current) applyAdminSettings(fresh, false);
        })
        .catch(() => {});
    }
  }

  const voiceOptions = hasVoices
    ? voices.map((v) => ({ value: v, label: v }))
    : [{ value: 'default', label: 'Default' }];

  return (
    <section className="settings-section" id="settings-speech">
      <h2 className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
        Text to Speech
      </h2>
      <div className="lib-settings overflow-hidden">
        <div className="notification-row">
          <div>
            <label htmlFor="pref-tts" className="cursor-pointer">
              Text to Speech
            </label>
            <Reveal open={hasKey}>
              <p className="draft-status mt-0.5 font-normal" id="pref-tts-detail">
                Card text is sent to OpenRouter.
              </p>
            </Reveal>
          </div>
          <button
            id="pref-tts"
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-describedby={hasKey ? 'pref-tts-detail' : undefined}
            className={`switch ${enabled ? 'on' : ''}`}
            onClick={() => {
              sampleReqRef.current++;
              if (enabled) stopSpeech();
              setSampleError('');
              void onUpdatePreferences({ textToSpeech: !enabled });
            }}
          />
        </div>

        {/* Off: only the switch shows. The key stays on the server for the other members. */}
        <Reveal open={enabled}>
          {isAdmin && (
            <>
              <div className="notification-row speech-key-row">
                <span id="speech-key-name">OpenRouter Key</span>
                <Swap id={adminState.hasKey ? 'saved' : 'field'} motion={() => LABEL}>
                  {adminState.hasKey ? (
                    <span className="speech-key-saved">
                      <b>••••{adminState.keyTail ?? ''}</b>
                      <button
                        type="button"
                        className="t-btn"
                        onClick={() => setConfirmRemove(true)}
                      >
                        Remove…
                      </button>
                    </span>
                  ) : (
                    <input
                      ref={keyInputRef}
                      id="speech-key"
                      aria-labelledby="speech-key-name"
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
                  )}
                </Swap>
              </div>

              <Reveal open={Boolean(keyError)}>
                <p id="speech-key-error" className="draft-status px-4 pb-3" role="status">
                  {keyError}
                </p>
              </Reveal>

              <Reveal open={!adminState.hasKey}>
                <p className="draft-status px-4 pb-3">Without a key, each device uses its own voice.</p>
              </Reveal>

              <Reveal open={adminState.hasKey}>
                <div className="notification-row model-line">
                  <span id="speech-model-name">Model</span>
                  <input
                    id="speech-model"
                    aria-labelledby="speech-model-name"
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
                    onFocus={() => { editingModel.current = true; }}
                    onChange={(e) => setModelInput(e.target.value)}
                    onBlur={(e) => {
                      editingModel.current = false;
                      e.currentTarget.scrollLeft = 0;
                      void saveModel();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.currentTarget.blur();
                      }
                    }}
                  />
                </div>

                <Reveal open={Boolean(modelError)}>
                  <p id="speech-model-error" className="draft-status px-4 pb-3" role="status">
                    {modelError}
                  </p>
                </Reveal>

                <Reveal open={Boolean(adminState.problem)}>
                  <p className="draft-status speech-problem" role="status">
                    {adminState.problem}
                  </p>
                </Reveal>
              </Reveal>
            </>
          )}

          <Reveal open={hasKey}>
            <div className="notification-row">
              <span>Voice</span>
              <Select
                ariaLabel="Voice"
                value={selectedVoice}
                options={voiceOptions}
                disabled={!hasVoices || savingModel}
                onChange={(v) => void handleVoiceChange(v)}
              />
            </div>

            <Reveal open={Boolean(sampleError)}>
              <p className="draft-status px-4 pb-3" role="status">
                {sampleError}
              </p>
            </Reveal>
          </Reveal>
        </Reveal>
      </div>

      <SheetModal
        open={confirmRemove}
        ariaLabel="Remove OpenRouter Key"
        noFields
        onClose={() => {
          if (!removingKey) setConfirmRemove(false);
        }}
        onClosed={() => {
          afterRemove.current?.();
          afterRemove.current = null;
        }}
        maxWidthClass="max-w-sm"
      >
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold">Remove the OpenRouter key?</div>
          <p className="text-sm leading-relaxed m-0" style={{ color: 'var(--ink-2)' }}>
            Every member goes back to the voice of their device. To use these voices again, you paste the key again.
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className="t-btn" disabled={removingKey} onClick={() => setConfirmRemove(false)}>
              Cancel
            </button>
            <button type="button" className="t-btn primary danger-fill" disabled={removingKey} onClick={() => void handleRemoveKey()}>
              {removingKey ? 'Removing…' : 'Remove Key'}
            </button>
          </div>
        </div>
      </SheetModal>
    </section>
  );
}
