import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MAX_AI_INSTRUCTIONS } from '@reverb/shared';
import { apiFetch, exportStackFile, type CardItem, type StackSummary, type StudyPreset } from '../lib/api';
import { rememberPresets, settingsData } from '../lib/settingsData';
import { useScreenReady } from '../components/ScreenStage';
import { MenuButton } from '../components/MenuButton';
import { Swap } from '../components/Swap';
import { Select } from '../components/Select';
import { AnchoredMenu } from '../components/AnchoredMenu';
import { playClick } from '../lib/sound';
import { motionReduced, useHeld } from '../lib/presence';
import type { ShowToast } from '../lib/toast';
import { count } from '../lib/words';
import { SheetModal } from '../components/ModalPortal';
import { isHexColor, resolveTagInk, TAG_COLOR_PRESETS } from '../lib/tagColors';
import { Icon } from './create/icons';
import { RewriteSheet, type RewriteResult } from './RewriteSheet';
import { rowSavesDone, StackCardList, type CardPatch } from './StackCardList';

/** Rows that leave fade (0.14s), then their room closes (0.3s): see .ix-rw.gone. */
const ROW_OUT_MS = 460;
const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, motionReduced() ? 0 : ms));

interface IndexScreenProps {
  stack: StackSummary;
  allStacks: StackSummary[];
  aiEnabled: boolean;
  onBack: () => void;
  onAddCards: () => void;
  onStudy: () => void;
  onSlugChanged?: (nextSlug: string) => void;
  onChanged: () => Promise<void>;
  onToast: ShowToast;
}

export function IndexScreen({ stack, allStacks, aiEnabled, onBack, onAddCards, onStudy, onSlugChanged, onChanged, onToast }: IndexScreenProps) {
  const [cards, setCards] = useState<CardItem[]>([]);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [editingStack, setEditingStack] = useState(false);
  const [presets, setPresets] = useState<StudyPreset[]>(() => settingsData().presets ?? []);
  const [stackPresetId, setStackPresetId] = useState('');
  // Limit fields hold text, so an empty field means "not set".
  const [limitFields, setLimitFields] = useState({ newLimit: '', reviewLimit: '', newLimitToday: '', reviewLimitToday: '' });
  const [stackName, setStackName] = useState(stack.name);
  const [stackColor, setStackColor] = useState(stack.tabColor);
  const [aiInstructions, setAiInstructions] = useState(stack.aiInstructions);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [moveAnchor, setMoveAnchor] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  // Cards that are leaving (their room closes) and cards that come back (their room opens).
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [arriving, setArriving] = useState<Set<string>>(new Set());
  const importInputRef = useRef<HTMLInputElement>(null);
  const tailRef = useRef<HTMLDivElement>(null);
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

  /** A row saved a change: the list keeps the new words (the row itself already shows them). */
  function cardSaved(id: string, patch: CardPatch) {
    setCards((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }

  async function pauseCard(card: CardItem) {
    const suspended = !card.suspended;
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(card.id)}`, { method: 'PATCH', body: JSON.stringify({ suspended }) });
      playClick(suspended ? 300 : 480);
      cardSaved(card.id, { suspended });
      await onChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update card');
    }
  }

  // ---------- A card that is forgotten too often ----------
  const [rewriting, setRewriting] = useState<CardItem | null>(null);
  const [rewrites, setRewrites] = useState<Record<string, number>>({});
  const cardsRef = useRef(cards);
  cardsRef.current = cards;
  async function openRewrite(id: string) {
    // The open row saves first: the AI model reads the card that the server has.
    await rowSavesDone();
    playClick(420);
    setRewriting(cardsRef.current.find((c) => c.id === id) ?? null);
  }
  async function cardRewritten({ card, addedIds }: RewriteResult) {
    setRewriting(null);
    setArriving(new Set(addedIds));
    await loadCards();
    setRewrites((prev) => ({ ...prev, [card.id]: (prev[card.id] ?? 0) + 1 }));
    window.setTimeout(() => setArriving(new Set()), 700);
    await onChanged();
  }

  /** Rows leave in order: each fades, then its room closes; then the list loads again. */
  async function foldOut(ids: string[]) {
    setLeaving(new Set(ids));
    await wait(ROW_OUT_MS);
    await loadCards();
    setLeaving(new Set());
  }

  async function deleteCard(id: string): Promise<boolean> {
    try {
      await apiFetch(`/api/cards/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete card');
      return false;
    }
    playClick(260);
    setSelected((prev) => ({ ...prev, [id]: false }));
    await foldOut([id]);
    await onChanged();
    onToast('Card deleted');
    return true;
  }

  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const format = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
    try {
      const content = await file.text();
      const res = await apiFetch<{ imported: number; skipped: number }>(`/api/transfer/stacks/${encodeURIComponent(stack.id)}/import`, {
        method: 'POST',
        body: JSON.stringify({ format, content }),
      });
      playClick(520);
      await loadCards();
      await onChanged();
      const imported = `Imported ${count(res.imported, 'card')}`;
      onToast(
        res.skipped === 0 ? imported : `${imported}. ${count(res.skipped, 'card')} had no front text and ${res.skipped === 1 ? 'was' : 'were'} left out.`,
        res.skipped === 0 ? 'success' : 'info',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Import failed');
    }
  }

  async function handleExport(format: 'json' | 'csv') {
    try {
      const outcome = await exportStackFile(stack.id, format);
      if (outcome === 'cancelled') return;
      playClick(460);
      // Say it now, not when the file is needed.
      if (cards.some((c) => c.frontImageId || c.backImageId)) onToast('Exported without the images: a stack file holds only words', 'info');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Export failed');
    }
  }

  function openRenameModal() {
    setStackName(stack.name);
    setStackColor(stack.tabColor);
    setAiInstructions(stack.aiInstructions);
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
      .then((res) => {
        rememberPresets(res.presets);
        setPresets(res.presets);
      })
      .catch(() => {});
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
          ...(aiEnabled ? { aiInstructions: aiInstructions.trim() } : {}),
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


  const selectedIds = Object.entries(selected)
    .filter(([, v]) => v)
    .map(([k]) => k);
  const selectedCards = cards.filter((c) => selected[c.id]);
  const allSelected = cards.length > 0 && cards.every((c) => Boolean(selected[c.id]));
  const anySelectedSuspended = selectedCards.some((c) => c.suspended);
  const otherStacks = allStacks.filter((s) => s.id !== stack.id);
  const dockOpen = selectedIds.length > 0;
  // While the bar leaves, it keeps its words (no "0 cards" on the way out).
  const heldCount = useHeld(selectedIds.length, dockOpen);
  const heldPaused = useHeld(anySelectedSuspended, dockOpen);
  useEffect(() => {
    if (!dockOpen) {
      setConfirmBatchDelete(false);
      setMoveAnchor(null);
    }
  }, [dockOpen]);

  async function runBatch(action: 'suspend' | 'unsuspend' | 'delete' | 'move', target?: StackSummary) {
    if (selectedIds.length === 0 || busy) return;
    const ids = selectedIds;
    const n = ids.length;
    const word = `${n} card${n === 1 ? '' : 's'}`;
    const body: Record<string, unknown> = { cardIds: ids, action };
    if (action === 'move') {
      if (!target) return;
      body.stackId = target.id;
    }
    // An open row saves first, so its change is not lost.
    (document.activeElement as HTMLElement | null)?.blur();
    setBusy(true);
    try {
      await rowSavesDone();
      await apiFetch('/api/cards/batch', { method: 'POST', body: JSON.stringify(body) });
      playClick(action === 'delete' ? 260 : 460);
      setSelected({});
      setConfirmBatchDelete(false);
      if (action === 'delete' || action === 'move') await foldOut(ids);
      else await loadCards();
      await onChanged();
      if (action === 'move' && target) {
        onToast(`Moved ${word} to ${target.name}`, 'info', { label: 'Undo', run: () => void undoMove(ids) });
      } else if (action === 'delete') {
        onToast(`Deleted ${word}`);
      } else {
        onToast(`${action === 'suspend' ? 'Paused' : 'Resumed'} ${word}`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not update cards');
    } finally {
      setBusy(false);
    }
  }

  /** Undo a move: the cards come back to this stack, and their rows open where they were. */
  async function undoMove(ids: string[]) {
    try {
      await apiFetch('/api/cards/batch', { method: 'POST', body: JSON.stringify({ cardIds: ids, action: 'move', stackId: stack.id }) });
      playClick(480);
      setArriving(new Set(ids));
      await loadCards();
      await onChanged();
      window.setTimeout(() => setArriving(new Set()), 700);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not move the cards back');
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

      <div className="index-split">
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
            <StackCardList
              stackId={stack.id}
              cards={cards}
              selected={selected}
              leaving={leaving}
              arriving={arriving}
              onToggle={(id) => setSelected((prev) => ({ ...prev, [id]: !prev[id] }))}
              onSaved={cardSaved}
              onPause={pauseCard}
              onRewrite={aiEnabled ? (id) => void openRewrite(id) : undefined}
              rewrites={rewrites}
              onDelete={deleteCard}
              onToast={onToast}
              tailRef={tailRef}
            />
          </>
        )}
      </div>
      </div>
      <div className="ac-tail" ref={tailRef} />
      <RewriteSheet card={rewriting} onClose={() => setRewriting(null)} onDone={(result) => void cardRewritten(result)} onToast={onToast} />

      {/* The batch bar: it rises in when cards are selected. The count shows once, in the list header. */}
      {typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-x-0 bottom-0 z-40 pointer-events-none px-4 pb-[calc(var(--bottom-bar-space,0px)+max(1rem,env(safe-area-inset-bottom)))]">
            <div
              className="floating-dock ix-dock w-full max-w-[720px] mx-auto"
              data-open={dockOpen ? 'true' : 'false'}
              aria-hidden={!dockOpen}
              inert={!dockOpen || undefined}
              role="toolbar"
              aria-label="Selected cards"
            >
              <Swap id={confirmBatchDelete ? 'ask' : 'keys'} layerClassName="ix-dock-row">
                {confirmBatchDelete ? (
                  <>
                    <span className="ix-dock-q">
                      Delete {heldCount} card{heldCount === 1 ? '' : 's'}?
                    </span>
                    <button type="button" className="t-btn" onClick={() => setConfirmBatchDelete(false)}>
                      Cancel
                    </button>
                    <button type="button" className="t-btn primary danger-fill" disabled={busy} onClick={() => runBatch('delete')}>
                      Delete
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="t-btn"
                      aria-haspopup="menu"
                      disabled={busy}
                      onClick={(e) => {
                        if (otherStacks.length === 0) return onToast('Create another stack first to move cards');
                        const key = e.currentTarget;
                        setMoveAnchor((cur) => (cur ? null : key));
                      }}
                    >
                      <Icon name="move" />
                      Move
                    </button>
                    <button type="button" className="t-btn" disabled={busy} onClick={() => runBatch(heldPaused ? 'unsuspend' : 'suspend')}>
                      <Icon name="pause" />
                      {heldPaused ? 'Resume' : 'Pause'}
                    </button>
                    <button type="button" className="t-btn ix-del" disabled={busy} onClick={() => setConfirmBatchDelete(true)}>
                      <Icon name="trash" />
                      Delete
                    </button>
                    <span className="ac-sp" />
                    <button type="button" className="t-btn icon-only" aria-label="Clear selection" title="Clear selection" onClick={() => setSelected({})}>
                      <Icon name="x" />
                    </button>
                  </>
                )}
              </Swap>
            </div>
          </div>,
          document.body,
        )}
      <AnchoredMenu
        label="Move to stack"
        place="above"
        anchor={moveAnchor}
        items={otherStacks.map((s) => ({ label: s.name, onSelect: () => void runBatch('move', s) }))}
        onClose={() => setMoveAnchor(null)}
      />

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
          {aiEnabled && (
            <div className="flex flex-col gap-1">
              <label htmlFor="index-ai" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
                AI Instructions
              </label>
              <textarea
                id="index-ai"
                className="t-input t-area w-full"
                rows={3}
                maxLength={MAX_AI_INSTRUCTIONS}
                placeholder="For each AI draft, like “answers in Spanish, with one example”"
                value={aiInstructions}
                onChange={(e) => setAiInstructions(e.target.value)}
              />
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button type="submit" className="t-btn primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </SheetModal>

      {/* Delete Stack Confirmation Modal */}
      <SheetModal open={confirmDelete} ariaLabel="Delete Stack" onClose={() => setConfirmDelete(false)} maxWidthClass="max-w-sm">
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold">Delete “{stack.name}”?</div>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
            This permanently removes the stack and all {stack.totalCards} card{stack.totalCards === 1 ? '' : 's'} inside it. Your past
            answers still count in Stats.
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
        <Select
          kind="field"
          id="stack-preset"
          className="w-full"
          value={preset.id}
          onChange={onPresetChange}
          options={presets.map((p) => ({ value: p.id, label: p.name }))}
        />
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
