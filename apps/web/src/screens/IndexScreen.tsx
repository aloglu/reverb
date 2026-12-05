import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { apiFetch, exportStackFile, extractPastedImage, uploadMediaFile, type CardItem, type StackSummary, type StudyPreset } from '../lib/api';
import { useScreenReady } from '../components/ScreenStage';
import { MenuButton } from '../components/MenuButton';
import { ClozeText } from '../components/CardFace';
import { useMediaQuery } from '../lib/useMediaQuery';
import { useHeld, usePresence } from '../lib/presence';
import { Swap } from '../components/Swap';
import { playClick } from '../lib/sound';
import { SheetModal } from '../components/ModalPortal';
import { ImageSlot } from '../components/ImageSlot';
import { isHexColor, resolveTagInk, TAG_COLOR_PRESETS } from '../lib/tagColors';

interface IndexScreenProps {
  stack: StackSummary;
  allStacks: StackSummary[];
  onBack: () => void;
  onAddCards: () => void;
  onStudy: () => void;
  onSlugChanged?: (nextSlug: string) => void;
  onChanged: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function IndexScreen({ stack, allStacks, onBack, onAddCards, onStudy, onSlugChanged, onChanged, onToast }: IndexScreenProps) {
  const [cards, setCards] = useState<CardItem[]>([]);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [editingStack, setEditingStack] = useState(false);
  const [presets, setPresets] = useState<StudyPreset[]>([]);
  const [stackPresetId, setStackPresetId] = useState('');
  // Limit fields hold text, so an empty field means "not set".
  const [limitFields, setLimitFields] = useState({ newLimit: '', reviewLimit: '', newLimitToday: '', reviewLimitToday: '' });
  const [stackName, setStackName] = useState(stack.name);
  const [stackColor, setStackColor] = useState(stack.tabColor);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [movingBatch, setMovingBatch] = useState(false);
  const [moveTargetId, setMoveTargetId] = useState('');
  const [editingCard, setEditingCard] = useState<CardItem | null>(null);
  const [editFront, setEditFront] = useState('');
  const [editBack, setEditBack] = useState('');
  const [editHint, setEditHint] = useState('');
  const [editFrontImageId, setEditFrontImageId] = useState<string | null>(null);
  const [editBackImageId, setEditBackImageId] = useState<string | null>(null);
  const [editSuspended, setEditSuspended] = useState(false);
  const [savingCard, setSavingCard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmCardDelete, setConfirmCardDelete] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  // Wide screens edit a card in a panel beside the list; smaller ones in a sheet.
  const wide = useMediaQuery('(min-width: 1024px)');
  // The edit panel slides back out before it leaves; it keeps its card meanwhile.
  const panel = usePresence(wide && editingCard !== null, 240);
  const panelCard = useHeld(editingCard, editingCard !== null);
  const reqSeqRef = useRef(0);
  // False until the first list arrives: the page then comes in with its cards, and never says "No cards" by mistake.
  const [loaded, setLoaded] = useState(false);
  useScreenReady(loaded);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  const loadCards = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const params = new URLSearchParams({ stackId: stack.id });
    if (debouncedQuery) params.set('q', debouncedQuery);
    try {
      const data = await apiFetch<{ cards: CardItem[] }>(`/api/cards?${params.toString()}`);
      if (seq === reqSeqRef.current) {
        setCards(data.cards);
        setLoaded(true);
      }
    } catch (err) {
      if (seq === reqSeqRef.current) {
        setLoaded(true);
        onToast(err instanceof Error ? err.message : 'Could not load cards');
      }
    }
  }, [debouncedQuery, onToast, stack.id]);

  useEffect(() => {
    loadCards();
  }, [loadCards]);

  function openEditCard(card: CardItem) {
    setEditFront(card.front);
    setEditBack(card.back);
    setEditHint(card.hint);
    setEditFrontImageId(card.frontImageId);
    setEditBackImageId(card.backImageId);
    setEditSuspended(card.suspended);
    setConfirmCardDelete(false);
    setEditingCard(card);
    playClick(420);
  }

  async function handleDeleteCard() {
    if (!editingCard || savingCard) return;
    setSavingCard(true);
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(editingCard.id)}`, { method: 'DELETE' });
      playClick(260);
      setEditingCard(null);
      setConfirmCardDelete(false);
      await loadCards();
      await onChanged();
      onToast('Card deleted');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete card');
    } finally {
      setSavingCard(false);
    }
  }

  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const format = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
    try {
      const content = await file.text();
      const res = await apiFetch<{ imported: number }>(`/api/transfer/stacks/${encodeURIComponent(stack.id)}/import`, {
        method: 'POST',
        body: JSON.stringify({ format, content }),
      });
      playClick(520);
      await loadCards();
      await onChanged();
      onToast(`Imported ${res.imported} card${res.imported === 1 ? '' : 's'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Import failed');
    }
  }

  async function handleExport(format: 'json' | 'csv') {
    try {
      const outcome = await exportStackFile(stack.id, format);
      if (outcome !== 'cancelled') playClick(460);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Export failed');
    }
  }

  async function handleSaveCard(e: React.FormEvent) {
    e.preventDefault();
    if (!editingCard || (!editFront.trim() && !editFrontImageId) || savingCard) return;
    setSavingCard(true);
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(editingCard.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          front: editFront.trim(),
          back: editBack.trim(),
          hint: editHint.trim(),
          frontImageId: editFrontImageId,
          backImageId: editBackImageId,
          suspended: editSuspended,
        }),
      });
      playClick(520);
      setEditingCard(null);
      await loadCards();
      await onChanged();
      onToast('Card updated');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update card');
    } finally {
      setSavingCard(false);
    }
  }

  function openRenameModal() {
    setStackName(stack.name);
    setStackColor(stack.tabColor);
    setStackPresetId(stack.study.presetId);
    const text = (v: number | null) => (v === null ? '' : String(v));
    setLimitFields({
      newLimit: text(stack.study.newLimit),
      reviewLimit: text(stack.study.reviewLimit),
      newLimitToday: text(stack.study.newLimitToday),
      reviewLimitToday: text(stack.study.reviewLimitToday),
    });
    setEditingStack(true);
    apiFetch<{ presets: StudyPreset[] }>('/api/presets')
      .then((res) => setPresets(res.presets))
      .catch(() => setPresets([]));
  }

  async function handleSaveStack(e: React.FormEvent) {
    e.preventDefault();
    if (!stackName.trim() || busy) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; slug?: string }>(`/api/stacks/${encodeURIComponent(stack.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: stackName.trim(),
          tabColor: stackColor,
          ...(presets.length > 0 ? { presetId: stackPresetId } : {}),
          ...limitValues(limitFields),
        }),
      });
      playClick(480);
      setEditingStack(false);
      await onChanged();
      if (res.slug && res.slug !== stack.slug) {
        onSlugChanged?.(res.slug);
      }
      onToast('Stack updated');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update stack');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteStack() {
    if (busy) return;
    setBusy(true);
    try {
      await apiFetch(`/api/stacks/${encodeURIComponent(stack.id)}`, { method: 'DELETE' });
      playClick(260);
      setConfirmDelete(false);
      await onChanged();
      onToast(`Deleted "${stack.name}"`);
      onBack();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete stack');
    } finally {
      setBusy(false);
    }
  }


  function renderCardForm() {
    return (
        <form className="flex flex-col gap-4" onSubmit={handleSaveCard}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-base font-bold">Edit Card</div>
            <button
              type="button"
              className="t-btn icon-only"
              style={{ height: 30, width: 30, minWidth: 30 }}
              onClick={() => setEditingCard(null)}
              title="Close"
              aria-label="Close"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="index-front" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Front
              </label>
              <ImageSlot imageId={editFrontImageId} label="Image" compact onChange={setEditFrontImageId} onError={onToast} />
            </div>
            <textarea
              id="index-front"
              className="t-input w-full resize-none"
              style={{ height: 'auto', paddingTop: 10, paddingBottom: 10 }}
              rows={2}
              value={editFront}
              onChange={(e) => setEditFront(e.target.value)}
              onPaste={async (e) => {
                const img = extractPastedImage(e);
                if (!img) return;
                e.preventDefault();
                try {
                  const uploaded = await uploadMediaFile(img);
                  setEditFrontImageId(uploaded.id);
                  playClick(460);
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not paste image');
                }
              }}
              required={!editFrontImageId}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="index-back" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                Back
              </label>
              <ImageSlot imageId={editBackImageId} label="Image" compact onChange={setEditBackImageId} onError={onToast} />
            </div>
            <textarea
              id="index-back"
              className="t-input w-full resize-none"
              style={{ height: 'auto', paddingTop: 10, paddingBottom: 10 }}
              rows={4}
              value={editBack}
              onChange={(e) => setEditBack(e.target.value)}
              onPaste={async (e) => {
                const img = extractPastedImage(e);
                if (!img) return;
                e.preventDefault();
                try {
                  const uploaded = await uploadMediaFile(img);
                  setEditBackImageId(uploaded.id);
                  playClick(460);
                } catch (err) {
                  onToast(err instanceof Error ? err.message : 'Could not paste image');
                }
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="index-hint" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Hint
            </label>
            <input
              id="index-hint"
              className="t-input w-full"
              value={editHint}
              onChange={(e) => setEditHint(e.target.value)}
              placeholder="Optional hint"
            />
          </div>
          <div className="flex items-center justify-between gap-3 pt-0.5">
            <span className="text-sm font-medium" style={{ color: 'var(--ink-2)' }}>
              Pause card
            </span>
            <button
              type="button"
              className={`switch ${editSuspended ? 'on' : ''}`}
              onClick={() => setEditSuspended((v) => !v)}
              aria-label="Toggle pause card"
            />
          </div>
          <div className="flex items-center justify-between gap-2 pt-1">
            <Swap id={confirmCardDelete ? 'confirm' : 'actions'} className="w-full">
            {confirmCardDelete ? (
              <div className="flex items-center justify-between gap-2 w-full">
                <span className="text-sm font-semibold min-w-0" style={{ color: 'var(--c-again)' }}>
                  Delete this card?
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <button type="button" className="t-btn" onClick={() => setConfirmCardDelete(false)}>
                    Keep
                  </button>
                  <button
                    type="button"
                    className="t-btn primary"
                    disabled={savingCard}
                    style={{
                      background: 'var(--c-again)',
                      '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)',
                    } as React.CSSProperties}
                    onClick={handleDeleteCard}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 w-full">
                <button
                  type="button"
                  className="t-btn"
                  style={{ color: 'var(--c-again)' }}
                  disabled={savingCard}
                  onClick={() => setConfirmCardDelete(true)}
                >
                  Delete Card
                </button>
                <button type="submit" className="t-btn primary" disabled={savingCard}>
                  {savingCard ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            )}
            </Swap>
          </div>
        </form>
    );
  }

  const selectedIds = Object.entries(selected)
    .filter(([, v]) => v)
    .map(([k]) => k);
  const [displayedSelectedCount, setDisplayedSelectedCount] = useState(0);
  useEffect(() => {
    if (selectedIds.length > 0) setDisplayedSelectedCount(selectedIds.length);
  }, [selectedIds.length]);
  const selectedCards = cards.filter((c) => selected[c.id]);
  const allSelected = cards.length > 0 && cards.every((c) => Boolean(selected[c.id]));
  const anySelectedSuspended = selectedCards.some((c) => c.suspended);
  const otherStacks = allStacks.filter((s) => s.id !== stack.id);

  async function runBatch(action: 'suspend' | 'unsuspend' | 'delete' | 'move', targetStackId?: string) {
    if (selectedIds.length === 0 || busy) return;
    const body: Record<string, unknown> = { cardIds: selectedIds, action };
    if (action === 'move') {
      if (!targetStackId) return;
      body.stackId = targetStackId;
    }

    setBusy(true);
    try {
      await apiFetch('/api/cards/batch', { method: 'POST', body: JSON.stringify(body) });
      playClick(460);
      setSelected({});
      setConfirmBatchDelete(false);
      setMovingBatch(false);
      // The open card changed under the form: close it, so a Save cannot undo the batch.
      if (editingCard && selectedIds.includes(editingCard.id)) setEditingCard(null);
      await loadCards();
      await onChanged();
      onToast(`Updated ${selectedIds.length} card${selectedIds.length === 1 ? '' : 's'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update cards');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-24 flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <button className="t-btn icon-only" onClick={onBack} title="Back" aria-label="Back">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <input
          className="t-input flex-1"
          style={{ background: 'var(--surface)' }}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search ${stack.name}…`}
          type="search"
        />
      </div>

      <div className="flex items-end justify-between gap-x-4 gap-y-3 flex-wrap">
        <div className="min-w-0 flex flex-col gap-1">
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight truncate m-0">{stack.name}</h1>
            <button className="t-btn icon-only shrink-0" onClick={openRenameModal} title="Edit stack" aria-label="Edit stack">
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
            </button>
          </div>
          <div className="text-sm font-semibold" style={{ color: 'var(--ink-2)' }}>
            {stack.totalCards} {stack.totalCards === 1 ? 'card' : 'cards'}
            {stack.dueCount > 0 ? `, ${stack.dueCount} due` : ''}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {stack.dueCount > 0 && (
            <button className="t-btn primary" onClick={onStudy}>
              Study {stack.dueCount}
            </button>
          )}
          <button className="t-btn" onClick={onAddCards}>
            Add Card
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,.csv,application/json,text/csv"
            className="hidden"
            aria-label="Import file"
            onChange={handleImportFile}
          />
          <MenuButton
            label="More stack actions"
            className="icon-only"
            items={[
              { label: 'Import JSON or CSV…', onSelect: () => importInputRef.current?.click() },
              { label: 'Export as JSON', onSelect: () => handleExport('json'), disabled: stack.totalCards === 0 },
              { label: 'Export as CSV', onSelect: () => handleExport('csv'), disabled: stack.totalCards === 0 },
              { label: 'Delete Stack…', onSelect: () => setConfirmDelete(true), danger: true },
            ]}
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.9" />
              <circle cx="12" cy="12" r="1.9" />
              <circle cx="19" cy="12" r="1.9" />
            </svg>
          </MenuButton>
        </div>
      </div>

      <div className={`index-split ${panel.mounted ? 'with-panel' : ''}`}>
      <div
        className="rounded-2xl overflow-hidden"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
      >
        {!loaded ? null : cards.length === 0 ? (
          <div className="p-8 text-center flex flex-col items-center gap-3">
            <div className="text-sm" style={{ color: 'var(--ink-2)' }}>
              {debouncedQuery ? 'No matching cards.' : 'No cards in this stack yet.'}
            </div>
            {!debouncedQuery && (
              <button className="t-btn primary" onClick={onAddCards}>
                + Add Cards
              </button>
            )}
          </div>
        ) : (
          <>
            <div
              className="flex items-center justify-between gap-3 px-4 py-2.5 border-b"
              style={{ borderColor: 'var(--line)', background: 'var(--surface-2)' }}
            >
              <label className="flex items-center gap-3 min-h-[44px] -my-2.5 -ml-3 pl-3 cursor-pointer select-none">
                <input
                  type="checkbox"
                  className="t-check"
                  checked={allSelected}
                  aria-label="Select all cards"
                  onChange={() => {
                    playClick(360, 0.02);
                    const next: Record<string, boolean> = {};
                    if (!allSelected) cards.forEach((c) => (next[c.id] = true));
                    setSelected(next);
                  }}
                />
                <span className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                  {selectedIds.length > 0
                    ? `${selectedIds.length} of ${cards.length} selected`
                    : `${cards.length} card${cards.length === 1 ? '' : 's'}`}
                </span>
              </label>
            </div>
            {cards.map((card) => (
              <div
                key={card.id}
                className="flex items-center gap-3 px-4 py-3 border-b last:border-b-0"
                style={{
                  borderColor: 'var(--line)',
                  background:
                    selected[card.id] || (wide && editingCard?.id === card.id) ? 'var(--accent-soft)' : 'transparent',
                  opacity: card.suspended ? 0.55 : 1,
                }}
              >
                <label className="t-check-hit">
                  <input
                    type="checkbox"
                    className="t-check"
                    checked={!!selected[card.id]}
                    aria-label={`Select ${card.front}`}
                    onChange={() => {
                      playClick(360, 0.02);
                      setSelected((prev) => ({ ...prev, [card.id]: !prev[card.id] }));
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="flex-1 min-w-0 min-h-[44px] flex items-center justify-between gap-3 text-left cursor-pointer bg-transparent border-0 p-0"
                  style={{ color: 'inherit' }}
                  onClick={() => openEditCard(card)}
                >
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold truncate">
                      {card.front ? <ClozeText text={card.front} /> : card.frontImageId ? 'Image' : ''}
                    </div>
                    <div className="text-xs truncate" style={{ color: 'var(--ink-2)' }}>
                      {card.back || 'Cloze card'}
                    </div>
                  </div>
                  {card.isLeech && (
                    <span
                      className="text-xs font-semibold shrink-0"
                      style={{ color: 'var(--c-again)' }}
                      title="Forgotten 8 or more times. Rewrite it or pause it."
                    >
                      leech
                    </span>
                  )}
                  <span
                    className="text-xs font-semibold tabular-nums shrink-0"
                    style={{ color: card.isDue ? 'var(--accent)' : 'var(--ink-3)' }}
                  >
                    {card.dueLabel}
                  </span>
                </button>
              </div>
            ))}
          </>
        )}
      </div>

      {panel.mounted && panelCard && (
        <aside className={`edit-panel ${panel.leaving ? 'edit-panel-out' : ''}`} role="region" aria-label="Edit Card" inert={panel.leaving || undefined}>
          <div key={panelCard.id} className="edit-panel-body">
            {renderCardForm()}
          </div>
        </aside>
      )}
      </div>

      {/* Floating bottom batch dock portaled to body so a transform on the page layer never traps position:fixed */}
      {typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-x-0 bottom-0 z-40 pointer-events-none px-4 pb-[calc(var(--bottom-bar-space,0px)+max(1rem,env(safe-area-inset-bottom)))]">
            <div
              className="floating-dock w-full max-w-[720px] mx-auto rounded-2xl px-4 py-2.5 flex items-center justify-between gap-2 flex-wrap"
              data-open={selectedIds.length > 0 ? 'true' : 'false'}
              style={{
                // A tray of keys on the theme surface, raised above the list (it floats).
                background: 'var(--surface)',
                color: 'var(--ink)',
                border: '1px solid var(--line-strong)',
                boxShadow: 'var(--card-shadow-air)',
              }}
              aria-hidden={selectedIds.length === 0}
            >
              <span className="text-xs font-semibold">{displayedSelectedCount} selected</span>
              <div className="flex items-center gap-1.5 flex-wrap">
                <button
                  className="t-btn"
                  style={{ height: 28, fontSize: 12 }}
                  disabled={busy || selectedIds.length === 0}
                  tabIndex={selectedIds.length > 0 ? 0 : -1}
                  onClick={() => {
                    if (otherStacks.length === 0) {
                      onToast('Create another stack first to move cards');
                      return;
                    }
                    setMoveTargetId(otherStacks[0].id);
                    setMovingBatch(true);
                  }}
                >
                  Move
                </button>
                <button
                  className="t-btn"
                  style={{ height: 28, fontSize: 12 }}
                  disabled={busy || selectedIds.length === 0}
                  tabIndex={selectedIds.length > 0 ? 0 : -1}
                  onClick={() => runBatch(anySelectedSuspended ? 'unsuspend' : 'suspend')}
                >
                  {anySelectedSuspended ? 'Resume' : 'Pause'}
                </button>
                <button
                  className="t-btn"
                  style={{ height: 28, fontSize: 12, color: 'var(--c-again)' }}
                  disabled={busy || selectedIds.length === 0}
                  tabIndex={selectedIds.length > 0 ? 0 : -1}
                  onClick={() => setConfirmBatchDelete(true)}
                >
                  Delete
                </button>
                <button
                  className="t-btn"
                  style={{ height: 28, fontSize: 12 }}
                  disabled={selectedIds.length === 0}
                  tabIndex={selectedIds.length > 0 ? 0 : -1}
                  onClick={() => setSelected({})}
                >
                  Close
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Edit Card: a sheet on phones and tablets (on wide screens, the panel beside the list) */}
      <SheetModal open={editingCard !== null && !wide} ariaLabel="Edit Card" onClose={() => setEditingCard(null)} maxWidthClass="max-w-md">
        {renderCardForm()}
      </SheetModal>

      {/* Edit Stack Modal */}
      <SheetModal open={editingStack} ariaLabel="Edit Stack" onClose={() => setEditingStack(false)} maxWidthClass="max-w-sm">
        <form className="flex flex-col gap-4" onSubmit={handleSaveStack}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-base font-bold">Edit Stack</div>
            <button
              type="button"
              className="t-btn icon-only"
              style={{ height: 30, width: 30, minWidth: 30 }}
              onClick={() => setEditingStack(false)}
              title="Close"
              aria-label="Close"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="index-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Name
            </label>
            <input
              id="index-name"
              className="t-input w-full"
              value={stackName}
              onChange={(e) => setStackName(e.target.value)}
              required
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="index-tag-color" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Tag Color
            </span>
            <div className="flex items-center gap-2 flex-wrap" role="group" aria-labelledby="index-tag-color">
              {TAG_COLOR_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="w-7 h-7 rounded-full cursor-pointer border-0"
                  style={{
                    background: preset.css,
                    outline: stackColor === preset.key ? '2px solid var(--ink)' : 'none',
                    outlineOffset: 2,
                  }}
                  onClick={() => setStackColor(preset.key)}
                  title={preset.label}
                  aria-label={`Tag color ${preset.label}`}
                  aria-pressed={stackColor === preset.key}
                />
              ))}
              <label
                className="w-7 h-7 rounded-full cursor-pointer inline-flex items-center justify-center text-xs font-bold overflow-hidden"
                style={{
                  background: isHexColor(stackColor) ? stackColor : 'var(--well)',
                  color: isHexColor(stackColor) ? resolveTagInk(stackColor, 1) : 'var(--ink-2)',
                  border: '1px dashed var(--line-strong)',
                  outline: isHexColor(stackColor) ? '2px solid var(--ink)' : 'none',
                  outlineOffset: 2,
                }}
                title="Custom color"
              >
                {!isHexColor(stackColor) && '+'}
                <input
                  type="color"
                  className="sr-only"
                  value={isHexColor(stackColor) ? stackColor : '#C4512C'}
                  onChange={(e) => setStackColor(e.target.value)}
                  aria-label="Custom tag color"
                />
              </label>
            </div>
          </div>
          {presets.length > 0 && (
            <StackStudyFields
              presets={presets}
              presetId={stackPresetId}
              onPresetChange={setStackPresetId}
              fields={limitFields}
              onFieldsChange={setLimitFields}
            />
          )}
          <div className="flex justify-end gap-2">
            <button type="submit" className="t-btn primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </SheetModal>

      {/* Move Cards Modal */}
      <SheetModal open={movingBatch} ariaLabel="Move Cards" onClose={() => setMovingBatch(false)} maxWidthClass="max-w-sm">
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold">
            Move {selectedIds.length} card{selectedIds.length === 1 ? '' : 's'}
          </div>
          <select
            className="t-select w-full"
            value={moveTargetId}
            onChange={(e) => setMoveTargetId(e.target.value)}
          >
            {otherStacks.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <div className="flex justify-end gap-2">
            <button className="t-btn" onClick={() => setMovingBatch(false)}>
              Cancel
            </button>
            <button className="t-btn primary" disabled={busy} onClick={() => runBatch('move', moveTargetId)}>
              {busy ? 'Moving…' : 'Move'}
            </button>
          </div>
        </div>
      </SheetModal>

      {/* Batch Delete Confirmation Modal */}
      <SheetModal open={confirmBatchDelete} ariaLabel="Delete Cards" onClose={() => setConfirmBatchDelete(false)} maxWidthClass="max-w-sm">
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold">
            Delete {selectedIds.length} card{selectedIds.length === 1 ? '' : 's'}?
          </div>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
            This permanently deletes the selected cards and their review history.
          </p>
          <div className="flex justify-end gap-2">
            <button className="t-btn" onClick={() => setConfirmBatchDelete(false)}>
              Cancel
            </button>
            <button
              className="t-btn primary"
              disabled={busy}
              style={{ background: 'var(--c-again)', '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)' } as React.CSSProperties}
              onClick={() => runBatch('delete')}
            >
              {busy ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </div>
      </SheetModal>

      {/* Delete Stack Confirmation Modal */}
      <SheetModal open={confirmDelete} ariaLabel="Delete Stack" onClose={() => setConfirmDelete(false)} maxWidthClass="max-w-sm">
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold">Delete “{stack.name}”?</div>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
            This permanently removes the stack and all {stack.totalCards} card{stack.totalCards === 1 ? '' : 's'} inside it.
          </p>
          <div className="flex justify-end gap-2">
            <button className="t-btn" onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
            <button
              className="t-btn primary"
              disabled={busy}
              style={{ background: 'var(--c-again)', '--btn-lip': 'color-mix(in srgb, var(--c-again) 74%, #000)' } as React.CSSProperties}
              onClick={handleDeleteStack}
            >
              {busy ? 'Deleting…' : 'Delete Stack'}
            </button>
          </div>
        </div>
      </SheetModal>
    </section>
  );
}

type LimitFields = { newLimit: string; reviewLimit: string; newLimitToday: string; reviewLimitToday: string };

/** Empty field = null (not set). Other values are whole numbers from 0 to 9999. */
function limitValues(fields: LimitFields) {
  const parse = (v: string) => {
    if (v.trim() === '') return null;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(9999, Math.max(0, n)) : null;
  };
  return {
    newLimit: parse(fields.newLimit),
    reviewLimit: parse(fields.reviewLimit),
    newLimitToday: parse(fields.newLimitToday),
    reviewLimitToday: parse(fields.reviewLimitToday),
  };
}

/**
 * The stack's preset and its daily limits at three levels. A filled-in
 * level beats the levels above it in this table: Today only > This stack > Preset.
 */
function StackStudyFields({
  presets,
  presetId,
  onPresetChange,
  fields,
  onFieldsChange,
}: {
  presets: StudyPreset[];
  presetId: string;
  onPresetChange: (id: string) => void;
  fields: LimitFields;
  onFieldsChange: (f: LimitFields) => void;
}) {
  const preset = presets.find((p) => p.id === presetId) ?? presets[0];
  const cell = (key: keyof LimitFields, placeholder: number, label: string) => (
    <input
      className="t-input no-spinner w-full text-right tabular-nums"
      type="number"
      inputMode="numeric"
      min={0}
      max={9999}
      value={fields[key]}
      placeholder={String(placeholder)}
      aria-label={label}
      onChange={(e) => onFieldsChange({ ...fields, [key]: e.target.value })}
    />
  );
  const newThisStack = fields.newLimit.trim() === '' ? preset.newPerDay : Number(fields.newLimit);
  const reviewThisStack = fields.reviewLimit.trim() === '' ? preset.reviewsPerDay : Number(fields.reviewLimit);

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <label className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }} htmlFor="stack-preset">
          Study Options Preset
        </label>
        <select id="stack-preset" className="t-select w-full" value={preset.id} onChange={(e) => onPresetChange(e.target.value)}>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <div
        className="grid items-center gap-x-2 gap-y-1.5 text-sm"
        style={{ gridTemplateColumns: 'minmax(0, 1fr) 5.5rem 5.5rem' }}
      >
        <span className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
          Daily Limits
        </span>
        <span className="text-xs font-semibold text-right" style={{ color: 'var(--ink-2)' }}>
          New
        </span>
        <span className="text-xs font-semibold text-right" style={{ color: 'var(--ink-2)' }}>
          Reviews
        </span>

        <span style={{ color: 'var(--ink-2)' }}>Preset</span>
        <span className="text-right tabular-nums px-3" style={{ color: 'var(--ink-2)' }}>
          {preset.newPerDay}
        </span>
        <span className="text-right tabular-nums px-3" style={{ color: 'var(--ink-2)' }}>
          {preset.reviewsPerDay}
        </span>

        <span>This stack</span>
        {cell('newLimit', preset.newPerDay, 'New cards per day for this stack')}
        {cell('reviewLimit', preset.reviewsPerDay, 'Reviews per day for this stack')}

        <span>Today only</span>
        {cell('newLimitToday', newThisStack, 'New cards today only')}
        {cell('reviewLimitToday', reviewThisStack, 'Reviews today only')}
      </div>
      <p className="text-xs" style={{ color: 'var(--ink-3)' }}>
        A filled-in row beats the rows above it. Today only ends at 4 AM.
      </p>
    </div>
  );
}
