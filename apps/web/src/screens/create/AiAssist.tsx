import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MAX_AI_INSTRUCTIONS, MAX_DRAFT_NOTES } from '@reverb/shared';
import { playClick } from '../../lib/sound';
import { clearDrafts, editBoard, editDraft, stopDrafts, undoDrafts, type Board, type Draft, type DraftTask } from '../../lib/draftBoard';
import { SIZE_MS, useHeightChange } from '../../lib/motion';
import { useHeld } from '../../lib/presence';
import { count } from '../../lib/words';
import { Reveal } from '../../components/Field';
import { Segmented } from '../../components/Segmented';
import { LABEL, RISE, Swap } from '../../components/Swap';
import { DraftList } from './DraftList';
import { dealIn, dealOut } from './motion';

/** Notes that are longer than one draft can take. */
export const tooLong = (notes: string) => notes.trim().length > MAX_DRAFT_NOTES;

/**
 * AI Assist: the notes, then the drafts. The AI model works on the server, and the cards
 * come in as it writes them. After that, all of them can be changed by a request in words,
 * and one of them can be written again.
 */
export function AiAssist({
  board,
  drafts,
  adding,
  start,
  onError,
}: {
  board: Board;
  /** The drafts to show (while they are being added, the ones from before). */
  drafts: Draft[];
  adding: boolean;
  start: (kind: DraftTask, more?: { request?: string; draftId?: string }) => Promise<boolean>;
  onError: (msg: string) => void;
}) {
  const { task } = board;
  const hasDrafts = drafts.length > 0;
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // Drafts from an earlier visit are simply there; drafts that come in now are dealt in.
  const [startedEmpty] = useState(!hasDrafts);
  const [request, setRequest] = useState('');
  const [asking, setAsking] = useState(false);
  const canChange = drafts.some((d) => !d.off && d.front.trim() !== '');

  // Drafts come in and go: the area grows and shrinks to them, so the main key under it never jumps.
  useHeightChange(box, drafts.length);
  useLayoutEffect(() => {
    const head = box.current?.querySelectorAll<HTMLElement>('.ac-dhead, .ac-ask');
    if (hasDrafts && startedEmpty && head) dealIn(Array.from(head));
  }, [hasDrafts, startedEmpty]);
  useEffect(() => {
    if (!hasDrafts) setAsking(false);
  }, [hasDrafts]);

  // A request that worked is done; one that failed stays, to be tried again.
  const last = useRef(task);
  useEffect(() => {
    if (last.current === 'change' && task === null && board.note?.tone !== 'error') setRequest('');
    // The note is at the top: too far away for someone who redoes a draft at the end.
    if (last.current === 'redo' && task === null && board.note) onError(board.note.text);
    last.current = task;
  }, [task, board.note, onError]);

  // What the last run has to say. It opens after the drafts have their room.
  const over = tooLong(board.notes);
  const say = over
    ? { text: `${board.notes.trim().length.toLocaleString('en-US')} characters. Up to ${MAX_DRAFT_NOTES.toLocaleString('en-US')} fit: draft from one part at a time.`, tone: 'error' as const }
    : task
      ? null
      : board.note;
  const [open, setOpen] = useState(say !== null);
  const words = say?.text ?? null;
  useEffect(() => {
    if (words === null) return setOpen(false);
    const timer = window.setTimeout(() => setOpen(true), SIZE_MS);
    return () => window.clearTimeout(timer);
  }, [words]);
  const said = useHeld(say, say !== null);

  const leave = (ids?: string[]) =>
    dealOut(Array.from(list.current?.querySelectorAll<HTMLElement>('.ac-d') ?? []).filter((el) => !ids || ids.includes(el.dataset.draft ?? '')));

  return (
    <div ref={box} style={adding ? { pointerEvents: 'none' } : undefined}>
      <div className="ac-notes">
        <textarea
          id="create-notes-or-topic"
          aria-label="Notes or topic"
          value={board.notes}
          onChange={(e) => editBoard({ notes: e.target.value })}
          placeholder="Paste notes or an article, or name a topic"
        />
      </div>
      <div className="ac-tools">
        <Segmented
          ariaLabel="Card style"
          value={board.style}
          onChange={(style) => editBoard({ style })}
          options={[
            { value: 'mixed', label: 'Both' },
            { value: 'basic', label: 'Basic' },
            { value: 'cloze', label: 'Cloze' },
          ]}
        />
        <Swap id={hasDrafts || task ? 'key' : 'none'} as="span" motion={() => RISE(200)} size="width">
          {hasDrafts || task ? (
            <button
              type="button"
              className="t-btn"
              disabled={adding || task === 'redo' || (!task && over)}
              onClick={() => {
                playClick(task ? 300 : 420);
                if (task) void stopDrafts();
                else void start('draft');
              }}
            >
              <Swap as="span" id={task && task !== 'redo' ? 'stop' : 'more'} motion={() => LABEL} size="width">
                {task && task !== 'redo' ? 'Stop' : 'Draft More'}
              </Swap>
            </button>
          ) : null}
        </Swap>
      </div>
      <Reveal open={open} className="reveal-even">
        <p className="ac-note" role="status" data-tone={said?.tone}>
          {said?.text}
        </p>
      </Reveal>
      {hasDrafts && (
        <div className="ac-drafts">
          <div className="ac-dhead">
            <Swap id={asking ? 'ask' : 'head'} layerClassName="ac-dhead-row" motion={() => RISE(180)}>
              {asking ? (
                <>
                  <b>Clear notes and drafts?</b>
                  <span className="ac-acts">
                    <button type="button" className="text-link" onClick={() => setAsking(false)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="text-link danger"
                      onClick={() => {
                        playClick(260);
                        void clearDrafts(() => leave());
                      }}
                    >
                      Clear
                    </button>
                  </span>
                </>
              ) : (
                <>
                  <b>{count(drafts.length, 'draft')}</b>
                  <span className="ac-acts">
                    {board.canUndo && (
                      <button
                        type="button"
                        className="text-link"
                        onClick={() => {
                          playClick(300);
                          void undoDrafts(leave);
                        }}
                      >
                        Undo Change
                      </button>
                    )}
                    <button type="button" className="text-link" onClick={() => setAsking(true)}>
                      Start Over
                    </button>
                  </span>
                </>
              )}
            </Swap>
          </div>
          <form
            className="ac-ask"
            onSubmit={(e) => {
              e.preventDefault();
              if (!request.trim() || task || !canChange) return;
              (document.activeElement as HTMLElement | null)?.blur();
              playClick(420);
              void start('change', { request: request.trim() });
            }}
          >
            <input
              className="t-input"
              aria-label="Ask for a change"
              placeholder="Ask for a change, like shorter answers"
              maxLength={MAX_AI_INSTRUCTIONS}
              enterKeyHint="send"
              autoComplete="off"
              readOnly={task === 'change'}
              value={request}
              onChange={(e) => setRequest(e.target.value)}
            />
            <button type="submit" className="t-btn" disabled={!request.trim() || task !== null || !canChange}>
              Apply
            </button>
          </form>
          <DraftList
            drafts={drafts}
            dealFirst={startedEmpty}
            redoingId={task === 'redo' ? board.taskDraftId : null}
            busy={task !== null}
            locked={task === 'change'}
            update={editDraft}
            onRedo={(draftId) => void start('redo', { draftId })}
            onStop={() => void stopDrafts()}
            onError={onError}
            listRef={list}
          />
        </div>
      )}
    </div>
  );
}
