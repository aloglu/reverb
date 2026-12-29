import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { attachScrollBar } from '../lib/scrollBar';
import { canAutoFocus, usePresence } from '../lib/presence';
import { dismissOutside, guardNativeSelects } from '../lib/dismiss';
import { KeyWords } from './KeyWords';

/**
 * True when the browser can restyle native <select> ("customizable select",
 * appearance: base-select) reliably: Chromium/Edge 135+.
 * Safari/WebKit and Firefox use our custom accessible popover dropdown below
 * so native iOS pickers never deadlock when an option opens a modal.
 */
const isWebKit =
  typeof navigator !== 'undefined' &&
  /AppleWebKit/i.test(navigator.userAgent) &&
  !/Chrome|Chromium|Edg|OPR|CriOS|FxiOS/i.test(navigator.userAgent);

export const RICH_SELECT =
  typeof CSS !== 'undefined' && !isWebKit && CSS.supports('appearance', 'base-select');
if (RICH_SELECT) guardNativeSelects();

export interface SelectOption {
  value: string;
  label: string;
  /** Quiet words at the right of the item, such as a card count. */
  detail?: string;
  /** A small accent tag at the right of the item, such as "New". */
  tag?: string;
  disabled?: boolean;
}

/** An item at the foot of the list that runs an action instead of choosing a value. */
export interface SelectAction {
  value: string;
  label: string;
  onPick: () => void;
}

interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** setting: a small key in a Settings row. field: a full-width form field. stack: the big stack key. */
  kind?: 'setting' | 'field' | 'stack';
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  /** An icon before the words in the key. */
  leading?: ReactNode;
  /** What the key shows for the chosen item. Default: its label. */
  renderValue?: (option: SelectOption) => ReactNode;
  action?: SelectAction;
  selectRef?: Ref<HTMLElement>;
}

interface PopPos {
  top?: number;
  bottom?: number;
  left: number;
  minWidth: number;
  width?: number;
  above: boolean;
}

function computePopPosition(trigger: HTMLElement, kind: 'setting' | 'field' | 'stack'): PopPos {
  const r = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 12;
  const gap = 8;
  const estH = Math.min(340, vh * 0.52);
  const spaceBelow = vh - r.bottom - gap - pad;
  const spaceAbove = r.top - gap - pad;
  const above = spaceBelow < Math.min(220, estH) && spaceAbove > spaceBelow;

  let minWidth = r.width;
  let width: number | undefined;
  let left = r.left;

  if (kind === 'setting') {
    minWidth = Math.max(r.width, 200);
    left = r.right - minWidth;
  } else if (kind === 'stack') {
    width = Math.min(300, vw - 32);
    minWidth = width;
    left = r.left + r.width / 2 - width / 2;
  } else {
    width = r.width;
  }

  const effectiveW = width ?? minWidth;
  left = Math.max(pad, Math.min(left, vw - effectiveW - pad));

  return above
    ? { bottom: vh - r.top + gap, left, minWidth, width, above: true }
    : { top: r.bottom + gap, left, minWidth, width, above: false };
}

/**
 * Custom accessible popover dropdown for Safari/WebKit and Firefox.
 * Matches the Chromium base-select design and spring motion without relying on
 * native iOS <select> pickers that can wedge when an option opens a modal.
 */
function CustomSelect({
  value,
  options,
  onChange,
  kind = 'setting',
  id,
  ariaLabel,
  disabled,
  className = '',
  leading,
  renderValue,
  action,
  selectRef,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const [pos, setPos] = useState<PopPos | null>(null);
  // Longer than its exit: taking the list off the page costs a frame, so that waits until the key's words are at rest.
  const pop = usePresence(open, 420);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  const setBtnRef = (el: HTMLButtonElement | null) => {
    btnRef.current = el;
    if (typeof selectRef === 'function') selectRef(el);
    else if (selectRef) (selectRef as { current: HTMLElement | null }).current = el;
  };

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return;
    setPos(computePopPosition(btnRef.current, kind));
  }, [open, kind]);

  useEffect(() => {
    if (!pop.mounted || !listRef.current || !barRef.current) return;
    return attachScrollBar(listRef.current, barRef.current);
  }, [pop.mounted, options.length]);

  useEffect(() => {
    if (!open) return;
    const release = dismissOutside(
      (t) => !!btnRef.current?.contains(t) || !!popRef.current?.contains(t),
      () => setOpen(false),
    );
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
        }
        setOpen(false);
        btnRef.current?.focus({ preventScroll: true });
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const items = Array.from(popRef.current?.querySelectorAll<HTMLButtonElement>('button:enabled') ?? []);
      if (!items.length) return;
      e.preventDefault();
      const at = items.findIndex((item) => item === document.activeElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : at + (e.key === 'ArrowDown' ? 1 : -1);
      items[(next + items.length) % items.length].focus();
    };
    const onViewportChange = () => {
      if (btnRef.current) setPos(computePopPosition(btnRef.current, kind));
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      release();
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, kind]);

  const chosen = options.find((o) => o.value === value) ?? options[0];
  const classes = `dd dd-custom dd-${kind} ${className}`.trim();

  const pickOption = (opt: SelectOption) => {
    if (opt.disabled) return;
    setOpen(false);
    if (popRef.current?.contains(document.activeElement)) btnRef.current?.focus({ preventScroll: true });
    if (opt.value !== value) onChange(opt.value);
  };

  return (
    <>
      <button
        ref={setBtnRef}
        type="button"
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onKeyDown={(e) => {
          if (open || !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
          e.preventDefault();
          setOpen(true);
          requestAnimationFrame(() => popRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
        }}
        aria-label={ariaLabel}
        disabled={disabled}
        data-open={open ? 'true' : undefined}
        className={classes}
        onClick={() => {
          if (disabled) return;
          setOpen((v) => !v);
        }}
      >
        <span className="dd-key">
          {leading}
          <KeyWords id={chosen ? chosen.value : ''}>
            {chosen ? (renderValue ? renderValue(chosen) : <span className="dd-nm">{chosen.label}</span>) : null}
          </KeyWords>
        </span>
        <span className="dd-chev" aria-hidden="true" />
      </button>

      {pop.mounted &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            id={listId}
            inert={!open}
            role="listbox"
            aria-label={ariaLabel}
            className={`dd-pop dd-pop-${kind} ${pop.leaving ? 'dd-pop-out' : 'dd-pop-in'} ${pos.above ? 'dd-pop-above' : ''}`.trim()}
            style={{
              position: 'fixed',
              top: pos.top !== undefined ? `${pos.top}px` : undefined,
              bottom: pos.bottom !== undefined ? `${pos.bottom}px` : undefined,
              left: `${pos.left}px`,
              minWidth: `${pos.minWidth}px`,
              width: pos.width !== undefined ? `${pos.width}px` : undefined,
            }}
          >
            <div className="dd-scr">
              <div ref={listRef} className="dd-opts">
                {options.map((o) => {
                  const selected = o.value === value;
                  return (
                    <button
                      key={o.value}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={o.disabled}
                      className={`dd-opt ${selected ? 'is-selected' : ''}`}
                      onClick={() => pickOption(o)}
                    >
                      <span className="dd-check" aria-hidden="true">
                        {selected ? '✓' : ''}
                      </span>
                      <span className="dd-nm">{o.label}</span>
                      {o.tag ? <span className="dd-tag">{o.tag}</span> : o.detail ? <span className="dd-ct">{o.detail}</span> : null}
                    </button>
                  );
                })}
              </div>
              <div ref={barRef} className="dd-bar" aria-hidden="true">
                <i />
              </div>
            </div>
            {action && (
              <button
                type="button"
                className="dd-opt dd-action"
                onClick={() => {
                  setOpen(false);
                  action.onPick();
                }}
              >
                <span className="dd-check dd-plus" aria-hidden="true">
                  +
                </span>
                <span className="dd-nm">{action.label}</span>
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

/**
 * Every dropdown in the app: Chromium's customizable <select> where supported,
 * and our matching accessible popover dropdown on Safari/WebKit and Firefox.
 */
export function Select(props: SelectProps) {
  if (!RICH_SELECT) return <CustomSelect {...props} />;
  return <NativeRichSelect {...props} />;
}

function NativeRichSelect({
  value,
  options,
  onChange,
  kind = 'setting',
  id,
  ariaLabel,
  disabled,
  className = '',
  leading,
  renderValue,
  action,
  selectRef,
}: SelectProps) {
  const own = useRef<HTMLSelectElement | null>(null);
  const setRef = (el: HTMLSelectElement | null) => {
    own.current = el;
    if (typeof selectRef === 'function') selectRef(el);
    else if (selectRef) (selectRef as { current: HTMLElement | null }).current = el;
  };

  useEffect(() => {
    const el = own.current;
    if (!el) return;
    const list = el.querySelector<HTMLElement>('.dd-opts');
    const bar = el.querySelector<HTMLElement>('.dd-bar');
    if (!list || !bar) return;
    return attachScrollBar(list, bar);
  }, []);

  const chosen = options.find((o) => o.value === value) ?? options[0];
  const classes = `dd dd-${kind} ${className}`;

  useLayoutEffect(() => {
    if (own.current && own.current.value !== value) own.current.value = value;
  });

  const handle = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const el = e.currentTarget;
    const next = el.value;
    if (!canAutoFocus()) el.blur();
    if (action && next === action.value) {
      el.value = value;
      action.onPick();
      return;
    }
    onChange(next);
    if (el.value !== value) el.value = value;
  };

  return (
    <select ref={setRef} id={id} aria-label={ariaLabel} className={classes} value={value} disabled={disabled} onChange={handle}>
      <button type="button" className="dd-key" tabIndex={-1}>
        {leading}
        <KeyWords id={chosen ? chosen.value : ''}>
          {chosen ? (renderValue ? renderValue(chosen) : <span className="dd-nm">{chosen.label}</span>) : null}
        </KeyWords>
      </button>
      <div className="dd-scr">
        <div className="dd-opts">
          {options.map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>
              <span className="dd-nm">{o.label}</span>
              {o.tag ? <span className="dd-tag">{o.tag}</span> : o.detail ? <span className="dd-ct">{o.detail}</span> : null}
            </option>
          ))}
        </div>
        <div className="dd-bar" aria-hidden="true">
          <i />
        </div>
      </div>
      {action && (
        <option value={action.value} className="dd-action">
          <span className="dd-nm">{action.label}</span>
        </option>
      )}
    </select>
  );
}
