import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { cardTypeOf, hasMarkdownFormatting } from '@reverb/shared';
import { extractPastedImage } from '../../lib/api';
import { canAutoFocus, usePresence } from '../../lib/presence';
import { playClick } from '../../lib/sound';
import { AnchoredMenu, type AnchoredMenuItem } from '../../components/AnchoredMenu';
import { CardBackContent, CardFrontContent } from '../../components/CardFace';
import { Reveal } from '../../components/Field';
import { Segmented } from '../../components/Segmented';
import { Swap } from '../../components/Swap';
import { fillField, makePill, readField } from './cloze';
import { Icon } from './icons';
import { mediaUrl, pickImageFile, uploadImage } from './media';
import { pillIn, pillOut } from './motion';

export interface CardData {
  front: string;
  back: string;
  hint: string;
  frontImageId: string | null;
  backImageId: string | null;
}

export const EMPTY_CARD: CardData = { front: '', back: '', hint: '', frontImageId: null, backImageId: null };

export interface CardEditorHandle {
  read: () => CardData;
  /** Fills the card (empty, or a card to bring back) and shows the front. */
  fill: (card: CardData) => void;
  /** The card on screen, for the flight into the stack key. */
  stage: () => HTMLElement | null;
  focus: () => void;
}

/** Empties a field that holds only the browser's leftover line break, so its placeholder shows again. */
function tidy(el: HTMLElement) {
  if (readField(el) === '' && el.querySelector('.blank') === null) el.replaceChildren();
}

/** Wraps the selected words of `field` in a hidden-word pill. Returns false if nothing in the field is selected. */
export function hideSelection(field: HTMLElement): boolean {
  const sel = getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed || !field.contains(sel.anchorNode)) {
    if (canAutoFocus()) field.focus();
    return false;
  }
  const range = sel.getRangeAt(0);
  const raw = range.toString();
  const word = raw.trim();
  if (!word) return false;
  const span = makePill(word);
  range.deleteContents();
  range.insertNode(span);
  sel.removeAllRanges();
  if (raw.endsWith(' ')) span.after(' ');
  if (raw.startsWith(' ')) span.before(' ');
  pillIn(span);
  return true;
}

/**
 * The card you write on, at study size: Front and Back are its two faces.
 * Keys under the card: Front | Back (flips the card), Hide word, Image, Hint.
 */
export function CardEditor({
  ref,
  onChange,
  onError,
  onEdit,
  onImageUploaded,
  onUploading,
  initial,
}: {
  ref?: Ref<CardEditorHandle>;
  /** A card to show when the editor first appears (read once, on mount). */
  initial?: CardData | null;
  onChange?: (canAdd: boolean) => void;
  onError: (msg: string) => void;
  /** Called after each change the user makes (words, pictures, hidden words, hint), for a card that saves on its own. */
  onEdit?: () => void;
  /** Called when an image upload finishes (even if the editor unmounted while it was uploading). */
  onUploading?: (loading: boolean) => void;
  onImageUploaded?: (side: 0 | 1, id: string) => void;
}) {
  const [side, setSide] = useState<0 | 1>(0);
  const [images, setImages] = useState<[string | null, string | null]>([null, null]);
  const [loading, setLoading] = useState<[boolean, boolean]>([false, false]);
  const [hintOpen, setHintOpen] = useState(false);
  const [hint, setHint] = useState('');
  const [hasMd, setHasMd] = useState(false);
  const [preview, setPreview] = useState(false);
  const [snapshot, setSnapshot] = useState<{ front: string; back: string }>({ front: '', back: '' });
  const previewBtn = usePresence(hasMd, 180);
  const [menuAt, setMenuAt] = useState<HTMLElement | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const front = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLDivElement>(null);
  const hintField = useRef<HTMLInputElement>(null);
  const imageKey = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // A filled card shows its front at once (no flip motion under a card that is being dealt).
  const instantFlip = useRef(false);
  const sideRef = useRef<0 | 1>(side);
  sideRef.current = side;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const onImageUploadedRef = useRef(onImageUploaded);
  onImageUploadedRef.current = onImageUploaded;

  const syncMarkdown = () => {
    const f = front.current ? readField(front.current) : '';
    const b = back.current ? readField(back.current) : '';
    const md = hasMarkdownFormatting(f) || hasMarkdownFormatting(b);
    setHasMd(md);
    if (!md) setPreview(false);
  };

  const report = (imgs = imagesRef.current) => {
    const f = front.current ? readField(front.current) : '';
    onChange?.(f !== '' || imgs[0] !== null);
    syncMarkdown();
  };
  const edited = () => onEdit?.();

  const put = (card: CardData) => {
    if (front.current) fillField(front.current, card.front, true);
    if (back.current) fillField(back.current, card.back, false);
    setImages([card.frontImageId, card.backImageId]);
    setHint(card.hint);
    setHintOpen(card.hint !== '');
    setPreview(false);
    report([card.frontImageId, card.backImageId]);
  };
  // The first card, once: it is on the front face already, so nothing flips.
  useLayoutEffect(() => {
    if (initial) put(initial);
  }, []);

  useImperativeHandle(ref, () => ({
    read: () => ({
      front: front.current ? readField(front.current) : '',
      back: back.current ? readField(back.current) : '',
      hint: hintOpen ? hint.trim() : '',
      frontImageId: imagesRef.current[0],
      backImageId: imagesRef.current[1],
    }),
    fill: (card) => {
      put(card);
      if (sideRef.current !== 0) {
        instantFlip.current = true;
        setSide(0);
      }
    },
    stage: () => stageRef.current,
    focus: () => front.current?.focus({ preventScroll: true }),
  }));

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!instantFlip.current || !el) return;
    instantFlip.current = false;
    el.style.transition = 'none';
    void el.offsetWidth;
    el.style.transition = '';
  }, [side]);

  // A flip puts the caret on the face that comes up on desktop only (never pop the phone keyboard).
  const flipped = useRef(false);
  useEffect(() => {
    if (!flipped.current) {
      flipped.current = true;
      return;
    }
    if (canAutoFocus()) (side === 0 ? front : back).current?.focus({ preventScroll: true });
  }, [side]);

  const setImage = (s: 0 | 1, id: string | null) => {
    const next: [string | null, string | null] = [...imagesRef.current] as [string | null, string | null];
    next[s] = id;
    imagesRef.current = next;
    setImages(next);
    report(next);
    edited();
  };

  const uploads = useRef([0, 0]);
  const upload = async (s: 0 | 1, file: File) => {
    const n = ++uploads.current[s];
    onUploading?.(true);
    setLoading((l) => (s === 0 ? [true, l[1]] : [l[0], true]));
    try {
      const id = await uploadImage(file);
      if (n !== uploads.current[s]) return;
      onImageUploadedRef.current?.(s, id);
      if (!mounted.current) return;
      playClick(460);
      setImage(s, id);
    } catch (err) {
      if (mounted.current) onError(err instanceof Error ? err.message : 'Could not add the image');
    } finally {
      if (n === uploads.current[s]) {
        if (mounted.current) setLoading((l) => (s === 0 ? [false, l[1]] : [l[0], false]));
        onUploading?.(false);
      }
    }
  };
  const choose = async (s: 0 | 1) => {
    const file = await pickImageFile();
    if (file) await upload(s, file);
  };

  const menuItems: AnchoredMenuItem[] = [
    { label: 'Replace Image…', icon: <Icon name="upload" />, onSelect: () => void choose(side) },
    { label: 'Remove Image', icon: <Icon name="trash" />, danger: true, onSelect: () => setImage(side, null) },
  ];
  const openImageMenu = () => {
    if (!images[side]) return void choose(side);
    setMenuAt((cur) => (cur ? null : imageKey.current));
  };

  const onPaste = (s: 0 | 1) => (e: React.ClipboardEvent) => {
    const img = extractPastedImage(e);
    if (!img) return;
    e.preventDefault();
    void upload(s, img);
  };

  const picture = (s: 0 | 1) => {
    const id = images[s];
    const state = loading[s] ? 'loading' : id ? `img:${id}` : 'none';
    return (
      <Swap id={state} className="ac-slot">
        {state === 'loading' ? (
          <div className="ac-pic ac-shim" />
        ) : id ? (
          <img className="ac-pic" src={mediaUrl(id)} alt="" onClick={openImageMenu} />
        ) : null}
      </Swap>
    );
  };

  /** Wraps the selected text in Markdown markers (Ctrl/Cmd+B, I, E, Shift+X). */
  const onFormatKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    const wrap =
      !e.shiftKey && key === 'b'
        ? '**'
        : !e.shiftKey && key === 'i'
          ? '*'
          : !e.shiftKey && key === 'e'
            ? '`'
            : e.shiftKey && key === 'x'
              ? '~~'
              : null;
    if (!wrap) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (!e.currentTarget.contains(range.commonAncestorContainer)) return;
    // Do not strip hidden cloze pills if the selection intersects one.
    if (range.cloneContents().querySelector('.blank')) return;
    e.preventDefault();
    const text = range.toString();
    const wrapped = `${wrap}${text}${wrap}`;
    // Prefer execCommand('insertText') so native Ctrl/Cmd+Z undo keeps working.
    const inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, wrapped);
    if (!inserted) {
      const node = document.createTextNode(wrapped);
      range.deleteContents();
      range.insertNode(node);
      const next = document.createRange();
      next.setStart(node, text.length > 0 ? node.length : wrap.length);
      next.collapse(true);
      sel.removeAllRanges();
      sel.addRange(next);
    } else if (text.length === 0 && sel.anchorNode && sel.anchorOffset >= wrap.length) {
      const next = document.createRange();
      next.setStart(sel.anchorNode, sel.anchorOffset - wrap.length);
      next.collapse(true);
      sel.removeAllRanges();
      sel.addRange(next);
    }
    tidy(e.currentTarget);
    report();
    edited();
  };

  // Taps on the paper focus its editor. Let the browser handle taps on text
  // so caret placement, selection, images and hidden words keep working.
  function focusPaper(e: React.MouseEvent<HTMLDivElement>) {
    if (preview || !(e.target as Element).matches('.ac-face, .ac-fc')) return;
    const field = side === 0 ? front.current : back.current;
    if (!field) return;
    // Keep an existing insertion point when the paper itself is pressed.
    // The usual mouse down would blur the editor before click refocuses it.
    if (e.type === 'mousedown') e.preventDefault();
    field.focus({ preventScroll: true });
  }

  const previewCard = {
    cardType: cardTypeOf(snapshot.front),
    front: snapshot.front,
    back: snapshot.back,
    frontImageId: images[0],
    backImageId: images[1],
  };

  return (
    <>
      <div className="ac-stage" ref={stageRef}>
        <div ref={cardRef} className={`ac-card ${side === 1 ? 'flipped' : ''}`}>
          <div className="ac-face front" onPaste={onPaste(0)} onMouseDown={focusPaper} onClick={focusPaper}>
            <div className="ac-fc">
              {preview && (
                <div className="ac-preview" onClick={() => setPreview(false)}>
                  <CardFrontContent card={previewCard} />
                </div>
              )}
              {!preview && picture(0)}
              <div
                ref={front}
                id="create-front"
                className="ac-ed"
                hidden={preview}
                contentEditable={!preview}
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                aria-label="Front"
                data-ph="Write the front"
                onKeyDown={onFormatKey}
                onInput={(e) => {
                  tidy(e.currentTarget);
                  report();
                  edited();
                }}
                onClick={(e) => {
                  const blank = (e.target as HTMLElement).closest('.blank');
                  if (blank instanceof HTMLElement)
                    void pillOut(blank).then(() => {
                      report();
                      edited();
                    });
                }}
              />
            </div>
          </div>
          <div className="ac-face back" onPaste={onPaste(1)} onMouseDown={focusPaper} onClick={focusPaper}>
            <div className="ac-fc">
              {preview && (
                <div className="ac-preview" onClick={() => setPreview(false)}>
                  <CardBackContent card={previewCard} />
                </div>
              )}
              {!preview && picture(1)}
              <div
                ref={back}
                id="create-back"
                className="ac-ed"
                hidden={preview}
                contentEditable={preview ? false : 'plaintext-only'}
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                aria-label="Back"
                data-ph="Write the back"
                onKeyDown={onFormatKey}
                onInput={(e) => {
                  tidy(e.currentTarget);
                  syncMarkdown();
                  edited();
                }}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="ac-tools">
        <Segmented
          ariaLabel="Card side"
          value={side === 0 ? 'front' : 'back'}
          onChange={(v) => {
            setMenuAt(null);
            setSide(v === 'front' ? 0 : 1);
          }}
          options={[
            { value: 'front', label: 'Front' },
            { value: 'back', label: 'Back' },
          ]}
        />
        <div className="ac-keys">
          {previewBtn.mounted && (
            <button
              type="button"
              className={`t-btn icon-only ac-key study-action ${preview ? 'active' : ''} ${previewBtn.leaving ? 'study-action-out' : ''}`}
              aria-label="Preview formatting"
              aria-pressed={preview}
              aria-hidden={previewBtn.leaving || undefined}
              disabled={previewBtn.leaving}
              title="Preview formatting"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                playClick(420);
                if (!preview) {
                  setSnapshot({
                    front: front.current ? readField(front.current) : '',
                    back: back.current ? readField(back.current) : '',
                  });
                }
                setPreview((p) => !p);
              }}
            >
              <Icon name="eye" />
            </button>
          )}
          <button
            type="button"
            className="t-btn icon-only ac-key"
            aria-label="Hide word"
            title="Hide word: select a word first"
            disabled={side === 1 || preview}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (front.current && hideSelection(front.current)) {
                playClick(460);
                report();
                edited();
              }
            }}
          >
            <Icon name="hide" />
          </button>
          <button
            ref={imageKey}
            type="button"
            className={`t-btn icon-only ac-key ${images[side] ? 'active' : ''}`}
            aria-label="Image"
            title="Image"
            aria-haspopup={images[side] ? 'menu' : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={openImageMenu}
          >
            <Icon name="image" />
          </button>
          <button
            type="button"
            className={`t-btn icon-only ac-key ${hintOpen ? 'active' : ''}`}
            aria-label="Hint"
            aria-pressed={hintOpen}
            title="Hint"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const open = !hintOpen;
              setHintOpen(open);
              edited();
              // On: the hint row shows. Off: it hides and keeps its words for later.
              if (open && canAutoFocus()) requestAnimationFrame(() => hintField.current?.focus({ preventScroll: true }));
            }}
          >
            <Icon name="hint" />
          </button>
        </div>
      </div>
      <Reveal open={hintOpen} className="reveal-even">
        <input
          ref={hintField}
          id="create-hint"
          className="ac-hint"
          value={hint}
          onChange={(e) => {
            setHint(e.target.value);
            edited();
          }}
          placeholder="Hint, shown only when you ask for it"
          aria-label="Hint"
        />
      </Reveal>
      <AnchoredMenu label="Image" anchor={menuAt} items={menuItems} onClose={() => setMenuAt(null)} />
    </>
  );
}
