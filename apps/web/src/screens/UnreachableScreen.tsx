import { useState } from 'react';
import { getPendingReviewCount } from '../lib/offlineQueue';
import { count } from '../lib/words';

/**
 * The app opened, but the server did not answer. It tries again on its own when
 * the connection returns or the app comes back on screen (see App.tsx).
 */
export function UnreachableScreen({ onRetry }: { onRetry: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const kept = getPendingReviewCount();
  return (
    <main className="min-h-dvh flex flex-col items-center justify-center gap-4 p-5 text-center">
      <div className="flex flex-col gap-1.5 max-w-xs">
        <h1 className="text-base font-bold">Can’t reach the server</h1>
        <p className="text-sm" style={{ color: 'var(--ink-2)' }}>
          You are offline, or reverb is not running.
          {kept > 0 && ` ${count(kept, 'answer')} on this device will be sent when it is back.`}
        </p>
      </div>
      <button
        className="t-btn primary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void onRetry().finally(() => setBusy(false));
        }}
      >
        {busy ? 'Trying…' : 'Try Again'}
      </button>
    </main>
  );
}
