import { useEffect, useRef, useState } from 'react';
import { apiFetch, type StackSummary, type TodaySummary } from '../lib/api';
import { playClick } from '../lib/sound';
import { SheetModal } from '../components/ModalPortal';
import {
  isHexColor,
  resolveTagBackground,
  resolveTagInk,
  TAG_COLOR_PRESETS,
} from '../lib/tagColors';

interface BoxScreenProps {
  stacks: StackSummary[];
  /** Cards due now in all stacks. */
  totalDue: number;
  today: TodaySummary | null;
  onReviewAll: () => void;
  /** Free Practice: answers do not change the schedule. */
  onPractice: () => void;
  onAddCards: () => void;
  onStudyStack: (stackId: string) => void;
  onOpenIndex: (stack: StackSummary) => void;
  onOpenHelp: () => void;
  onStacksChanged: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function BoxScreen({ stacks, totalDue, today, onReviewAll, onPractice, onAddCards, onStudyStack, onOpenIndex, onOpenHelp, onStacksChanged, onToast }: BoxScreenProps) {
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState('accent');
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!creating) return;
    if (window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) {
      const raf = window.requestAnimationFrame(() => nameInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [creating]);

  async function handleCreateStack(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch('/api/stacks', {
        method: 'POST',
        body: JSON.stringify({ name: newName.trim(), tabColor: newColor }),
      });
      playClick(500);
      setNewName('');
      setCreating(false);
      await onStacksChanged();
      onToast('Stack created');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not create stack');
    } finally {
      setSubmitting(false);
    }
  }

  const totalCards = stacks.reduce((sum, st) => sum + st.totalCards, 0);

  return (
    <section className="screen-in home w-full max-w-[960px] mx-auto px-4 sm:px-9 pt-2 pb-10">
      <div className="home-today">
        <h1 className="text-[26px] sm:text-[28px] font-bold tracking-tight leading-none pt-1">Today</h1>
        {stacks.length > 0 && (
          <TodayFolder
            stacks={stacks}
            totalCards={totalCards}
            totalDue={totalDue}
            today={today}
            onReviewAll={onReviewAll}
            onPractice={onPractice}
            onAddCards={onAddCards}
          />
        )}
      </div>

      <div className="home-stacks">
        <div className="flex items-center justify-between gap-3 min-h-[36px]">
          <h2 className="text-[17px] font-bold tracking-tight">Stacks</h2>
          {stacks.length > 0 && (
            <button className="t-btn" onClick={() => setCreating(true)}>
              New Stack
            </button>
          )}
        </div>
        {stacks.length === 0 ? (
          <div
            className="rounded-3xl p-8 text-center flex flex-col items-center gap-4"
            style={{ background: 'var(--well)', border: '1px solid var(--line)', boxShadow: 'var(--well-shadow)' }}
          >
            <div className="text-base font-bold">No stacks yet</div>
            <div className="flex items-center gap-2">
              <button className="t-btn primary" onClick={() => setCreating(true)}>
                New Stack
              </button>
              <button className="t-btn" onClick={onOpenHelp}>
                How It Works
              </button>
            </div>
          </div>
        ) : (
          <div className="stack-grid">
            {stacks.map((stack) => {
              const tabBg = resolveTagBackground(stack.tabColor, stack.dueCount);
              const tabInk = resolveTagInk(stack.tabColor, stack.dueCount);
              const tag = stack.totalCards === 0 ? 'empty' : stack.dueCount > 0 ? `${stack.dueCount} due` : 'clear';
              return (
                <div key={stack.id} className="folder">
                  <div className="folder-sheet-2">
                    <div className="folder-tab" style={{ background: tabBg, color: tabInk }}>
                      {tag}
                    </div>
                  </div>
                  <div className="folder-sheet" />
                  <div className="folder-front">
                    <div className="flex flex-col gap-1 min-w-0">
                      {/* The name is the folder's button: its hit area covers the whole folder. */}
                      <button
                        type="button"
                        className="folder-open text-[19px] font-bold tracking-tight leading-snug [overflow-wrap:anywhere]"
                        aria-label={`${stack.totalCards === 0 ? 'Add cards to' : 'Study'} ${stack.name}, ${tag}`}
                        onClick={() => {
                          playClick(340);
                          onStudyStack(stack.id);
                        }}
                      >
                        {stack.name}
                      </button>
                      <div className="text-xs font-medium tabular-nums" style={{ color: 'var(--ink-3)' }}>
                        {stack.totalCards} {stack.totalCards === 1 ? 'card' : 'cards'}
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-3 border-t" style={{ borderColor: 'var(--line)' }}>
                      <span className="text-xs font-medium" style={{ color: 'var(--ink-3)' }}>
                        {lastReviewText(stack.lastReviewAt)}
                      </span>
                      <button
                        className="index-link"
                        onClick={() => {
                          playClick(360);
                          onOpenIndex(stack);
                        }}
                        aria-label={`Edit ${stack.name}`}
                      >
                        Edit
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <SheetModal open={creating} ariaLabel="New Stack" onClose={() => setCreating(false)} maxWidthClass="max-w-sm">
        <form className="flex flex-col gap-4" onSubmit={handleCreateStack}>
          <div className="text-base font-bold">New Stack</div>
          <div className="flex flex-col gap-1">
            <label htmlFor="new-stack-name" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Name
            </label>
            <input
              id="new-stack-name"
              ref={nameInputRef}
              className="t-input w-full"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Phrasal Verbs, Networking, History…"
              required
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span id="new-stack-tag-color" className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
              Tag Color
            </span>
            <div className="flex items-center gap-2 flex-wrap" role="group" aria-labelledby="new-stack-tag-color">
              {TAG_COLOR_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="w-7 h-7 rounded-full cursor-pointer border-0"
                  style={{
                    background: preset.css,
                    outline: newColor === preset.key ? '2px solid var(--ink)' : 'none',
                    outlineOffset: 2,
                  }}
                  onClick={() => setNewColor(preset.key)}
                  title={preset.label}
                  aria-label={`Tag color ${preset.label}`}
                  aria-pressed={newColor === preset.key}
                />
              ))}
              <label
                className="w-7 h-7 rounded-full cursor-pointer inline-flex items-center justify-center text-xs font-bold overflow-hidden"
                style={{
                  background: isHexColor(newColor) ? newColor : 'var(--well)',
                  color: isHexColor(newColor) ? resolveTagInk(newColor, 1) : 'var(--ink-2)',
                  border: '1px dashed var(--line-strong)',
                  outline: isHexColor(newColor) ? '2px solid var(--ink)' : 'none',
                  outlineOffset: 2,
                }}
                title="Custom color"
              >
                {!isHexColor(newColor) && '+'}
                <input
                  type="color"
                  className="sr-only"
                  value={isHexColor(newColor) ? newColor : '#C4512C'}
                  onChange={(e) => setNewColor(e.target.value)}
                  aria-label="Custom tag color"
                />
              </label>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="t-btn" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button type="submit" className="t-btn primary" disabled={submitting}>
              {submitting ? 'Creating…' : 'Create Stack'}
            </button>
          </div>
        </form>
      </SheetModal>
    </section>
  );
}

interface TodayFolderProps {
  stacks: StackSummary[];
  totalCards: number;
  totalDue: number;
  today: TodaySummary | null;
  onReviewAll: () => void;
  onPractice: () => void;
  onAddCards: () => void;
}

/**
 * The day's work as one large folder. The whole folder is one button, and its
 * key sinks with it. Three states: cards due, all clear, and no cards yet.
 */
function TodayFolder({ stacks, totalCards, totalDue, today, onReviewAll, onPractice, onAddCards }: TodayFolderProps) {
  const state = totalCards === 0 ? 'empty' : totalDue > 0 ? 'due' : 'clear';
  const action = state === 'due' ? onReviewAll : state === 'clear' ? onPractice : onAddCards;
  const dueStacks = stacks.filter((st) => st.dueCount > 0);
  const from = dueStacks.length === 1 ? `from ${dueStacks[0].name}` : `from ${dueStacks.length} stacks`;
  const minutes = today?.msPerCard ? (totalDue * today.msPerCard) / 60000 : null;
  const estimate = minutes === null ? null : minutes < 1 ? 'Under a minute' : `About ${Math.round(minutes)} ${Math.round(minutes) === 1 ? 'minute' : 'minutes'}`;

  let label: string;
  if (state === 'due') label = `Start review: ${totalDue} ${totalDue === 1 ? 'card' : 'cards'}${estimate ? `, ${estimate.toLowerCase()}` : ''}`;
  else if (state === 'clear') label = 'All clear. Practice anyway';
  else label = 'No cards yet. Add cards';

  return (
    <button
      type="button"
      className="folder folder-today"
      data-state={state}
      aria-label={label}
      onClick={() => {
        if (state === 'due') playClick(340);
        action();
      }}
    >
      <span className="folder-sheet-2" aria-hidden="true">
        <span className="folder-tab">{state === 'due' ? 'due' : state}</span>
      </span>
      <span className="folder-sheet" aria-hidden="true" />
      <span className="folder-front">
        {/* A new key re-runs the entry motion when the state changes. */}
        <span key={state} className="today-body panel-in">
          {state === 'due' && (
            <>
              <span className="flex items-baseline gap-2.5">
                <span key={totalDue} className="today-count tabular-nums">{totalDue}</span>
                <span className="today-unit">
                  {totalDue === 1 ? 'card' : 'cards'}
                  <br />
                  to review
                </span>
              </span>
              <span className="today-note">{estimate ? `${estimate}, ${from}` : `${from.charAt(0).toUpperCase()}${from.slice(1)}`}</span>
            </>
          )}
          {state === 'clear' && (
            <>
              <span className="today-title">All clear</span>
              <span className="today-note">
                {today && today.reviewed > 0
                  ? `You reviewed ${today.reviewed} ${today.reviewed === 1 ? 'card' : 'cards'} today.`
                  : 'Nothing is due now.'}
                {today?.limitReached ? (
                  <>
                    <br />
                    More cards are due, but you reached today’s limit.
                  </>
                ) : today?.nextDueAt ? (
                  <>
                    <br />
                    The next card is due {nextDueText(today.nextDueAt)}.
                  </>
                ) : null}
              </span>
            </>
          )}
          {state === 'empty' && (
            <>
              <span className="today-title">No cards yet</span>
              <span className="today-note">Add cards to a stack to start.</span>
            </>
          )}
        </span>
        <span className={`today-key ${state === 'clear' ? '' : 'primary'}`} aria-hidden="true">
          {state === 'due' ? 'Start Review' : state === 'clear' ? 'Practice Anyway' : 'Add Cards'}
        </span>
      </span>
    </button>
  );
}

const DAY_MS = 86_400_000;

function startOfDay(t: number) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "Reviewed today", "Reviewed 3 days ago": calendar days on this device. */
function lastReviewText(at: number | null): string {
  if (at === null) return 'Not reviewed yet';
  const days = Math.round((startOfDay(Date.now()) - startOfDay(at)) / DAY_MS);
  if (days <= 0) return 'Reviewed today';
  if (days === 1) return 'Reviewed yesterday';
  if (days < 30) return `Reviewed ${days} days ago`;
  return `Reviewed on ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** "at 6:40 PM", "tomorrow at 9:10 AM" or "on Dec 9". */
function nextDueText(at: number): string {
  const days = Math.round((startOfDay(at) - startOfDay(Date.now())) / DAY_MS);
  const time = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (days <= 0) return `at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  return `on ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}
