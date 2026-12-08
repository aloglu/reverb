import { createPortal } from 'react-dom';
import { useHeld, usePresence } from '../lib/presence';

export interface StackSaveToastState {
  phase: 'saving' | 'success' | 'error';
  count: number;
  stackName: string;
  onToday?: boolean;
}

/**
 * Persistent tactile toast for saving AI-drafted cards into a stack.
 * Shuffles 3 paper cards while saving, snaps them square in green on success
 * and carries over onto Today, or tilts them apart in red on error.
 */
export function StackSaveToast({ state }: { state: StackSaveToastState | null }) {
  const open = state !== null;
  const presence = usePresence(open, 240);
  const shown = useHeld(state, open);

  if (!presence.mounted || !shown) return null;

  const cardsWord = `${shown.count} ${shown.count === 1 ? 'card' : 'cards'}`;
  const sizerText = `Stacking ${cardsWord}…`;
  const mainText =
    shown.phase === 'saving'
      ? sizerText
      : shown.phase === 'success'
        ? `Stacked ${cardsWord}`
        : 'Could not stack';
  const subText = shown.phase === 'error' ? 'Please try again' : `Into ${shown.stackName}`;
  const pileClass =
    shown.phase === 'saving'
      ? 'shuffling'
      : shown.phase === 'success'
        ? 'squared'
        : 'failed';

  return createPortal(
    <div
      className={`stack-toast ${shown.phase === 'success' ? 'success' : ''} ${shown.phase === 'error' ? 'error' : ''} ${shown.onToday ? 'on-today' : ''}`.trim()}
      data-state={presence.leaving ? 'closed' : 'open'}
      role={shown.phase === 'error' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div className={`stack-mini-pile ${pileClass}`} aria-hidden="true">
        <div className="stack-mini-card c1" />
        <div className="stack-mini-card c2" />
        <div className="stack-mini-card c3" />
      </div>
      <div className="stack-toast-copy">
        <div className="stack-toast-slot">
          <span className="stack-toast-text sizer" aria-hidden="true">
            {sizerText}
          </span>
          <span className="stack-toast-text">{mainText}</span>
        </div>
        <div className="stack-toast-sub">{subText}</div>
      </div>
    </div>,
    document.body,
  );
}
