import { useEffect, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { attachScrollBar } from '../lib/scrollBar';
import { canAutoFocus } from '../lib/presence';
import { LABEL, Swap } from './Swap';

/**
 * True when the browser can restyle its own dropdown ("customizable select",
 * appearance: base-select): Chrome and Edge 135+, Safari 27+. Other browsers
 * (Firefox today) show the plain dropdown, which works the same way.
 */
export const RICH_SELECT = typeof CSS !== 'undefined' && CSS.supports('appearance', 'base-select');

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
  selectRef?: Ref<HTMLSelectElement>;
}

function fallbackText(o: SelectOption): string {
  const extra = [o.detail, o.tag?.toLowerCase()].filter(Boolean).join(', ');
  return extra ? `${o.label} (${extra})` : o.label;
}

/**
 * Every dropdown in the app: the browser's own <select>, with a new look.
 * Screen readers, keys (arrows, Home/End, letters, Esc) and forms work as
 * with any select.
 *
 * Motion: the list grows out of the key and goes back into it the same way
 * (CSS). The key's words change in sequence (the old words leave, then the
 * new words come in) while the key changes width with them.
 */
export function Select({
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
    else if (selectRef) (selectRef as { current: HTMLSelectElement | null }).current = el;
  };

  useEffect(() => {
    const el = own.current;
    if (!RICH_SELECT || !el) return;
    const list = el.querySelector<HTMLElement>('.dd-opts');
    const bar = el.querySelector<HTMLElement>('.dd-bar');
    if (!list || !bar) return;
    return attachScrollBar(list, bar);
  }, []);

  const chosen = options.find((o) => o.value === value) ?? options[0];
  const classes = `${RICH_SELECT ? 'dd' : 't-select'} dd-${kind} ${kind === 'setting' ? 'setting-select' : ''} ${className}`;

  // Keep the DOM <select> value synced with the controlled prop even when a parent
  // intercepts onChange (for example, opening a confirmation dialog before committing).
  useLayoutEffect(() => {
    if (own.current && own.current.value !== value) own.current.value = value;
  });

  const handle = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const el = e.currentTarget;
    const next = el.value;
    if (!canAutoFocus()) el.blur();
    if (action && next === action.value) {
      // The action item is not a value: the key keeps the chosen item.
      el.value = value;
      action.onPick();
      return;
    }
    onChange(next);
    // If onChange did not synchronously commit a new value, keep DOM value aligned on this tick too.
    if (el.value !== value) el.value = value;
  };

  if (!RICH_SELECT) {
    return (
      <select ref={setRef} id={id} aria-label={ariaLabel} className={classes} value={value} disabled={disabled} onChange={handle}>
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {fallbackText(o)}
          </option>
        ))}
        {action && <option value={action.value}>{action.label}</option>}
      </select>
    );
  }

  return (
    <select ref={setRef} id={id} aria-label={ariaLabel} className={classes} value={value} disabled={disabled} onChange={handle}>
      <button type="button" className="dd-key" tabIndex={-1}>
        {leading}
        <Swap as="span" id={chosen ? chosen.value : ''} motion={() => LABEL} size="width" className="dd-val-box" layerClassName="dd-val">
          {chosen ? (renderValue ? renderValue(chosen) : <span className="dd-nm">{chosen.label}</span>) : null}
        </Swap>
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
