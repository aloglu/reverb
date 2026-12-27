import { useLayoutEffect, useRef, useState } from 'react';
import { EASE } from '../lib/motion';
import { canAutoFocus, motionReduced } from '../lib/presence';
import { RollNumber } from './RollNumber';
import { RICH_SELECT, Select, type SelectOption } from './Select';

export const NEW_STACK = '__new__';

export interface StackChoice {
  id: string;
  name: string;
  count: number;
  /** A stack that does not exist yet: it is made when the first cards are added. */
  isNew?: boolean;
}

const pile = (
  <span className="stack-pile" aria-hidden="true">
    <i />
    <i />
    <i />
  </span>
);

/**
 * The stack key of Add Cards: a dropdown of the stacks with their card counts.
 * "New Stack…" closes the list, then the key turns into a name field in the
 * same place. Enter keeps the name; Esc, or an empty field, brings the key
 * back as it was. With no stacks at all, the name field shows at once.
 */
export function StackPicker({
  choices,
  value,
  onChoose,
  onName,
  keyRef,
  fieldOnly = false,
  fieldValue = '',
}: {
  choices: StackChoice[];
  /** No stacks exist: only the name field shows, and its words are `fieldValue`. */
  fieldOnly?: boolean;
  fieldValue?: string;
  value: string;
  onChoose: (id: string) => void;
  /** A name for a new stack. */
  onName: (name: string) => void;
  keyRef?: React.RefObject<HTMLElement | null>;
}) {
  const [naming, setNaming] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // A new key after naming: it shows the new name at once (no word change under the field).
  const [epoch, setEpoch] = useState(0);
  const slot = useRef<HTMLDivElement>(null);
  const keyBox = useRef<HTMLSpanElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLElement | null>(null);
  const empty = fieldOnly;
  const showField = empty || naming || leaving;

  const options: SelectOption[] = choices.map((c) => ({
    value: c.id,
    label: c.name,
    detail: c.isNew ? undefined : String(c.count),
    tag: c.isNew ? 'New' : undefined,
  }));
  if (!value) options.unshift({ value: '', label: 'Choose stack', disabled: true });
  const countOf = (id: string) => choices.find((c) => c.id === id);

  const startNaming = () => {
    // Wait for the dropdown picker (custom or native iOS sheet) to close before expanding the field.
    const wait = () => {
      const el = select.current;
      if (el && RICH_SELECT && el.matches(':open')) return requestAnimationFrame(wait);
      window.setTimeout(() => setNaming(true), motionReduced() ? 0 : 260);
    };
    wait();
  };

  // The key turns into the field: the key fades, the field grows from the key's width to its own.
  useLayoutEffect(() => {
    if (!naming) return;
    const f = field.current;
    const k = keyBox.current;
    if (!f) return;
    if (canAutoFocus()) f.focus();
    if (!k) return;
    // The key is hidden only when its fade has ended (hidden at once, it would vanish in one frame).
    const hide = () => {
      if (naming) k.style.visibility = 'hidden';
    };
    if (motionReduced()) return hide();
    // The key's own width (its box floats and takes the slot's width).
    const w0 = (k.querySelector('select') ?? k).getBoundingClientRect().width;
    const w1 = f.getBoundingClientRect().width;
    k.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: 'forwards' }).finished.then(hide, () => undefined);
    f.animate([{ width: `${w0}px`, opacity: 0 }, { width: `${w1}px`, opacity: 1 }], { duration: 300, easing: EASE.even });
  }, [naming]);

  // The field turns back into the key: the field shrinks to the key's width as it fades; the key comes back.
  useLayoutEffect(() => {
    if (!leaving) return;
    const f = field.current;
    const k = keyBox.current;
    if (k) k.style.visibility = '';
    if (!f || !k || motionReduced()) {
      setLeaving(false);
      return;
    }
    k.getAnimations().forEach((a) => a.cancel());
    k.style.visibility = '';
    const kw = (k.querySelector('select') ?? k).getBoundingClientRect().width;
    const fw = f.getBoundingClientRect().width;
    const anim = f.animate([{ width: `${fw}px`, opacity: 1 }, { width: `${kw}px`, opacity: 0 }], { duration: 260, easing: EASE.even, fill: 'forwards' });
    k.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: 80, easing: EASE.spring, fill: 'backwards' });
    anim.finished.then(
      () => setLeaving(false),
      () => setLeaving(false),
    );
  }, [leaving]);

  const finish = (raw: string) => {
    if (!naming) return;
    const name = raw.trim();
    if (name) onName(name);
    setEpoch((n) => n + 1);
    setNaming(false);
    setLeaving(true);
    if (canAutoFocus()) {
      requestAnimationFrame(() => keyBox.current?.querySelector('select')?.focus({ preventScroll: true }));
    }
  };

  return (
    <div className="stack-slot" ref={slot}>
      {!empty && (
        <span ref={keyBox} className="stack-keybox" data-hidden={naming || undefined} data-float={naming || leaving || undefined}>
          <Select
            key={epoch}
            kind="stack"
            ariaLabel="Stack"
            value={value}
            options={options}
            onChange={onChoose}
            leading={pile}
            selectRef={(el) => {
              select.current = el;
              if (keyRef) (keyRef as { current: HTMLElement | null }).current = el;
            }}
            renderValue={(o) => {
              const c = countOf(o.value);
              return (
                <>
                  <span className="dd-nm">{o.label}</span>
                  {c?.isNew ? <span className="dd-tag">New</span> : <span className="dd-ct">{c ? <RollNumber value={c.count} /> : null}</span>}
                </>
              );
            }}
            action={{ value: NEW_STACK + 'action', label: 'New Stack…', onPick: startNaming }}
          />
        </span>
      )}
      {showField && (
        <input
          ref={field}
          className="stack-namefield"
          placeholder="Stack name"
          aria-label="New stack name"
          enterKeyHint="done"
          readOnly={leaving}
          {...(empty ? { value: fieldValue } : {})}
          onKeyDown={(e) => {
            if (empty) {
              if (e.key === 'Enter') e.currentTarget.blur();
              return;
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              finish(e.currentTarget.value);
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              finish('');
            }
          }}
          onChange={(e) => {
            if (empty) onName(e.currentTarget.value);
          }}
          onBlur={(e) => {
            if (!empty) finish(e.currentTarget.value);
          }}
        />
      )}
    </div>
  );
}
