import type { ReactNode, Ref } from 'react';
import { Reveal } from './Field';

/** What a popup shows before something that is hard to take back: the question, what happens, and two keys. */
export function Warning({
  title,
  children,
  action,
  busy = false,
  error = '',
  heading,
  onCancel,
  onConfirm,
}: {
  title: string;
  children: ReactNode;
  /** The red key says what it does. */
  action: string;
  busy?: boolean;
  error?: string;
  heading?: Ref<HTMLHeadingElement>;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <h2 ref={heading} className="text-base font-bold [overflow-wrap:anywhere]">
        {title}
      </h2>
      <div className="text-xs leading-relaxed" style={{ color: 'var(--ink-2)' }}>
        {children}
      </div>
      <div>
        <div className="flex justify-end gap-2">
          <button type="button" className="t-btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="t-btn primary danger-fill" disabled={busy} onClick={onConfirm}>
            {action}
          </button>
        </div>
        <Reveal open={!!error}>
          <p className="draft-status pt-3" role="alert">
            {error}
          </p>
        </Reveal>
      </div>
    </div>
  );
}
