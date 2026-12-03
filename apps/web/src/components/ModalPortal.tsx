import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const SHEET_EXIT_MS = 240;

interface SheetModalProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  maxWidthClass?: string;
  panelClassName?: string;
}

export function SheetModal({
  open,
  onClose,
  children,
  maxWidthClass = 'max-w-sm',
  panelClassName = '',
}: SheetModalProps) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const [vp, setVp] = useState<{ top: number; height: number } | null>(null);

  useEffect(() => {
    if (open) {
      setMounted(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, SHEET_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!mounted) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [mounted]);

  useEffect(() => {
    if (!mounted) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      setVp({ top: vv.offsetTop, height: vv.height });
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [mounted]);

  if (!mounted) return null;

  const state = visible ? 'open' : 'closed';

  return createPortal(
    <div
      className="sheet-backdrop fixed inset-x-0 top-0 bottom-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
      data-state={state}
      style={vp ? { top: `${vp.top}px`, height: `${vp.height}px`, bottom: 'auto' } : undefined}
      onClick={onClose}
    >
      <div
        className={`sheet-panel w-full ${maxWidthClass} rounded-t-3xl sm:rounded-2xl px-5 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:p-5 max-h-[90%] overflow-y-auto ${panelClassName}`}
        data-state={state}
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-9 h-1 rounded-full mx-auto mb-3 sm:hidden" style={{ background: 'var(--line-strong)' }} />
        {children}
      </div>
    </div>,
    document.body,
  );
}
