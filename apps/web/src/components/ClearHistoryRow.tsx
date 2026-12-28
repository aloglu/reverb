import { useState } from 'react';
import { apiFetch } from '../lib/api';
import { flushPendingReviews, getPendingReviewCount } from '../lib/offlineQueue';
import { forgetStats, prefetchStats } from '../lib/statsData';
import type { ShowToast } from '../lib/toast';
import { SheetModal } from './ModalPortal';

/** Settings → Account: delete all of the user's own answers. Every member can do this, for their own history only. */
export function ClearHistoryRow({ userId, onCleared, onToast }: { userId: string; onCleared: () => void; onToast: ShowToast }) {
  const [confirm, setConfirm] = useState(false);
  const [clearing, setClearing] = useState(false);

  const clearHistory = async () => {
    setClearing(true);
    try {
      // Answers that wait on this device would come into the new history later.
      await flushPendingReviews(userId);
      if (getPendingReviewCount(userId) > 0) throw new Error('Some answers on this device are not sent yet. Try again when you are online.');
      await apiFetch('/api/stats/history', { method: 'DELETE' });
      // A load that started before the clear still has the old numbers.
      forgetStats();
      prefetchStats();
      onCleared();
      setConfirm(false);
      onToast('Study history cleared', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'The history was not cleared.', 'error');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
      <span className="text-sm font-semibold">Study History</span>
      <button className="t-btn" aria-label="Clear Study History" onClick={() => setConfirm(true)}>
        Clear…
      </button>

      <SheetModal open={confirm} ariaLabel="Clear Study History" onClose={() => setConfirm(false)} maxWidthClass="max-w-sm">
        <div className="flex flex-col gap-4">
          <div className="text-base font-bold">Clear your study history?</div>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
            This deletes all your past answers, so retention, streaks and activity start again from zero. Your cards stay, and
            they come back on the same days as before. <b style={{ color: 'var(--ink)' }}>You cannot undo this.</b>
          </p>
          <div className="flex justify-end gap-2">
            <button className="t-btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="t-btn primary danger-fill"
              disabled={clearing}
              onClick={clearHistory}
            >
              {clearing ? 'Clearing…' : 'Clear History'}
            </button>
          </div>
        </div>
      </SheetModal>
    </div>
  );
}
