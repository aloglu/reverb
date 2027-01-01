import { useEffect, useRef, useState } from 'react';
import type { Activity, ActivityIcon } from '@reverb/shared';
import { apiFetch } from '../lib/api';
import { draftsChanged } from '../lib/draftBoard';
import { daysAgo } from '../lib/days';
import { playClick } from '../lib/sound';
import type { ShowToast } from '../lib/toast';
import { Icon, type IconName } from '../screens/create/icons';
import { Reveal } from './Field';
import { SheetModal } from './ModalPortal';
import { Segmented, type SegmentedOption } from './Segmented';
import { SIDE, Swap } from './Swap';

type Who = 'all' | 'you' | 'assistants';
const WHO: SegmentedOption<Who>[] = [
  { value: 'all', label: 'All' },
  { value: 'you', label: 'You' },
  { value: 'assistants', label: 'Assistants' },
];
const ICONS: Record<ActivityIcon, IconName> = {
  study: 'cards',
  add: 'plus',
  edit: 'pencil',
  move: 'move',
  pause: 'pause',
  resume: 'play',
  trash: 'trash',
  restore: 'undo',
  options: 'sliders',
  stack: 'folder',
  drafts: 'page',
  image: 'image',
};
/** The newest changes show first. A key shows more. */
const PAGE = 50;

const load = async () => (await apiFetch<{ activity: Activity[] }>('/api/history')).activity;
const timeOf = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
function dayOf(at: number): string {
  const days = daysAgo(at);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return new Date(at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
}

function Line({ item, open, busy, onOpen, onUndo }: { item: Activity; open: boolean; busy: boolean; onOpen: () => void; onUndo: () => void }) {
  const more = item.parts.length > 0;
  const words = (
    <>
      <span className="history-tile">
        <Icon name={ICONS[item.icon]} />
      </span>
      <span className="min-w-0">
        <span className={`history-title ${item.undone ? 'undone' : ''}`}>{item.summary}</span>
        <span className="history-meta">
          {item.name} · {timeOf(item.time)}
          {more && <Icon name="chevron" className={`history-chevron ${open ? 'open' : ''}`} />}
        </span>
      </span>
    </>
  );
  return (
    <li className="history-line">
      <div className="history-row">
        {more ? (
          <button type="button" className="history-main" aria-expanded={open} onClick={onOpen}>
            {words}
          </button>
        ) : (
          <div className="history-main">{words}</div>
        )}
        {item.undone ? (
          <span className="history-undone">Undone</span>
        ) : (
          item.undoable && (
            <button type="button" className="t-btn shrink-0" aria-label={'Undo: ' + item.summary} disabled={busy} onClick={onUndo}>
              Undo
            </button>
          )
        )}
      </div>
      {more && (
        <Reveal open={open}>
          <dl className="history-parts">
            {item.parts.map((p, i) => (
              <div key={i}>
                <dt>{p.label}</dt>
                <dd>{p.value}</dd>
              </div>
            ))}
          </dl>
        </Reveal>
      )}
    </li>
  );
}

/** Settings: everything that changed in the last 30 days, by the member and by assistants. */
export function HistoryRow({ toast, onChange }: { toast: ShowToast; onChange: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [items, setItems] = useState<Activity[]>([]);
  const [who, setWho] = useState<Who>('all');
  const [limit, setLimit] = useState(PAGE);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (error) heading.current?.closest('[role="dialog"]')?.scrollTo({ top: 0 });
  }, [error]);

  // Like Trash, the popup opens with its lines in it.
  async function show() {
    if (loading) return;
    setLoading(true);
    try {
      setItems(await load());
      setWho('all');
      setLimit(PAGE);
      setOpened(new Set());
      setError('');
      setOpen(true);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  async function undo(item: Activity) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await apiFetch('/api/approvals/' + item.id + '/undo', { method: 'POST' });
      playClick(480);
      // The Undo key goes away: keep the focus in the popup.
      heading.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
      draftsChanged();
      await Promise.all([load().then(setItems), onChange()]);
    } catch (e) {
      setError((e as Error).message);
      await load().then(setItems, () => {});
    } finally {
      setBusy(false);
    }
  }

  const assistants = items.some((a) => a.connectionId);
  const shown = items.filter((a) => who === 'all' || (who === 'you') === !a.connectionId);
  const days: { day: string; lines: Activity[] }[] = [];
  for (const item of shown.slice(0, limit)) {
    const day = dayOf(item.time);
    if (days.at(-1)?.day !== day) days.push({ day, lines: [] });
    days.at(-1)!.lines.push(item);
  }

  return (
    <div className="notification-row">
      <span>Changes</span>
      <button type="button" className="t-btn" aria-haspopup="dialog" aria-busy={loading} onClick={show}>
        Open History
      </button>
      <SheetModal open={open} ariaLabel="History" onClose={() => setOpen(false)} maxWidthClass="max-w-lg">
        <div className="sheet-heading z-10 flex min-h-11 items-center justify-between gap-2">
          <h2 ref={heading} className="text-lg font-bold">
            History
          </h2>
          <button type="button" className="t-btn icon-only" aria-label="Close" onClick={() => setOpen(false)}>
            <Icon name="x" />
          </button>
        </div>
        <div className="lib-content history">
          <Reveal open={!!error}>
            <p className="lib-note" role="alert">
              {error}
            </p>
          </Reveal>
          {assistants && (
            <Segmented
              ariaLabel="Changes by"
              className="history-who"
              options={WHO}
              value={who}
              onChange={(next) => {
                playClick(420);
                setLimit(PAGE);
                setWho(next);
              }}
            />
          )}
          <Swap id={who} motion={(from, to) => SIDE(WHO.findIndex((w) => w.value === to) > WHO.findIndex((w) => w.value === from) ? 1 : -1)}>
            {!shown.length && <p className="lib-note">No changes in the last 30 days.</p>}
            {days.map(({ day, lines }) => (
              <section key={day}>
                <h3>{day}</h3>
                <ul>
                  {lines.map((item) => (
                    <Line
                      key={item.id}
                      item={item}
                      open={opened.has(item.id)}
                      busy={busy}
                      onOpen={() =>
                        setOpened((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(item.id)) next.add(item.id);
                          return next;
                        })
                      }
                      onUndo={() => void undo(item)}
                    />
                  ))}
                </ul>
              </section>
            ))}
            {shown.length > limit ? (
              <div className="flex justify-center pt-4">
                <button type="button" className="t-btn" onClick={() => setLimit((n) => n + PAGE)}>
                  Show More
                </button>
              </div>
            ) : (
              !!shown.length && <p className="lib-note">Changes are kept for 30 days.</p>
            )}
          </Swap>
        </div>
      </SheetModal>
    </div>
  );
}
