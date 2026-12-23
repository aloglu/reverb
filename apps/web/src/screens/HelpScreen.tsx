import { useEffect, useRef } from 'react';
import { useScreenShown } from '../components/ScreenStage';

interface HelpScreenProps {
  onBack: () => void;
  /** The id of an entry to show first, for a link from another page (for example 'presets'). */
  topic?: string | null;
}

const GUIDE_ITEMS: { id?: string; title: string; body: string }[] = [
  {
    title: 'How Spaced Repetition (FSRS) works',
    body: 'Instead of cramming the same cards every day, reverb schedules each card to come back right before you are likely to forget it. Each time you recall a card cleanly, the wait grows longer—from minutes to days to months.',
  },
  {
    title: 'Rating buttons & "in 3d" labels',
    body: 'After flipping a card, rate how well you remembered it: Again (forgot), Hard (struggled), Good (remembered cleanly), or Easy (instant). The small label like "in 3d" shows when that card will next appear if you choose that button. You can hide these labels anytime in Settings.',
  },
  {
    title: 'Cards you forget come back',
    body: 'A new card, or a card you answer with Again, goes through short learning steps: 1 minute and 10 minutes for new cards, 10 minutes for forgotten cards. When a step ends, the card comes back in the same session. If no other cards are left, it comes back early when its step ends within the learn ahead limit (20 minutes; change it in Settings). Set the limit to 0 to always wait.',
  },
  {
    title: 'Basic vs. Cloze cards',
    body: 'A Basic card has a prompt on the front and the answer on the back. A Cloze card hides one or more words inside a sentence—wrap words in double curly braces like {{look after}} (or highlight text and click "Make blank") to turn them into fill-in-the-blank cards.',
  },
  {
    id: 'presets',
    title: 'Daily limits & study presets',
    body: [
      'A preset is a set of study options. Many stacks can use the same preset. When you change a preset, you change the options of each stack that uses it.',
      'Each stack uses the Default preset until you choose a different one. To choose a stack\'s preset, open the stack and select Edit Stack. In Edit Stack, you can also set limits for one stack only, or for today only.',
      'The default limits are 20 new cards and 200 reviews a day for each stack. New cards also count toward the review limit.',
      'Maximum Interval is the longest time that a card can wait before it comes back. A shorter maximum shows the card more often, and gives you more reviews.',
      'Study All uses the limits of the Default preset for its total. A new day starts at 4 AM.',
    ].join('\n\n'),
  },
  {
    title: 'FSRS vs. Free Practice',
    body: 'FSRS mode shows only cards due today and updates their schedule when you rate them. Free Practice lets you drill any stack whenever you want without changing your FSRS schedule.',
  },
  {
    title: 'Flip vs. Typed recall',
    body: 'Flip mode lets you recall the answer in your head and tap to flip. Typed mode lets you type the answer first and shows a character diff on the back—you still choose your final rating.',
  },
  {
    id: 'formatting',
    title: 'Formatting cards',
    body: [
      'Card fronts and backs support basic Markdown:',
      '- **bold** for bold text, *italic* for italic text, and ~~strike~~ for strikethrough.\n- `code` for inline code, or triple backticks (```) for a multi-line code block with syntax highlighting.\n- [label](https://example.com) for links (tapping a link opens it in a new tab without flipping the card).\n- Start lines with - to make a bullet list, and leave a blank line to separate paragraphs.',
      'In the card editor, you can also use Ctrl/⌘+B (bold), Ctrl/⌘+I (italic), Ctrl/⌘+E (inline code), and Ctrl/⌘+Shift+X (strikethrough).',
    ].join('\n\n'),
  },
  {
    id: 'ai',
    title: 'Drafting cards with AI',
    body: [
      'AI Assist, in Add Cards, writes cards from your notes, from an article, or about a topic. In the notes you can also say how many cards you want, for whom, and in which language. Choose an AI key in Settings first.',
      'The work runs on the server: you can leave the page or lock your phone, and the drafts wait for you. Nothing is added before you select Add Cards.',
      'Tap a draft to change it. Redo writes that one again. To change all of them, say what you want under the number of drafts, for example “shorter answers” or “remove the easy ones”. Undo Change brings the old drafts back. Draft More adds cards from the same notes and keeps the drafts that you have.',
      'Each stack can have its own AI Instructions, for example “answers in Spanish, with one example”. To set them, open the stack and select Edit Stack.',
      'A card that you forgot 8 times is marked as a leech. Rewrite, in the message that Study shows or under the open card on the stack page, suggests a clearer card, or one card for each fact. Your card changes only when you select Replace. The new cards start from the beginning.',
    ].join('\n\n'),
  },
  {
    id: 'backups',
    title: 'Backups and stack files',
    body: [
      'A backup is one zip file with all members, stacks, cards, study history and images. Saved AI keys are not in it. Only the admin can make and restore backups, in Settings under Data.',
      'Automatic backups are saved on this server at 3\u00A0AM, each day or each week. Keep sets how many backups stay; older ones are deleted. Export a backup from time to time, and keep it on another device.',
      'Restore replaces all data on this server with a backup. reverb saves a backup of the current data first. After a restore, everyone signs in again.',
      'To copy one stack, open it and use the menu beside Add Card. You can export the stack as a JSON or CSV file, and import cards from these files. Every member can do this. A stack file holds the words of the cards and which cards are paused. Images and the study schedule are not in it, so imported cards start as new cards.',
    ].join('\n\n'),
  },
];

/** Every keyboard shortcut in reverb. Keep this list in step with the key handlers. */
const SHORTCUTS: { group: string; rows: { keys: string[][]; action: string }[] }[] = [
  {
    group: 'Study',
    rows: [
      { keys: [['Space']], action: 'Show the answer' },
      { keys: [['1']], action: 'Again' },
      { keys: [['2']], action: 'Hard' },
      { keys: [['3']], action: 'Good' },
      { keys: [['4']], action: 'Easy' },
      { keys: [['Z'], ['Ctrl/⌘', 'Z']], action: 'Undo the last answer' },
    ],
  },
  {
    group: 'Card Editor',
    rows: [
      { keys: [['Ctrl/⌘', 'B']], action: 'Bold (**text**)' },
      { keys: [['Ctrl/⌘', 'I']], action: 'Italic (*text*)' },
      { keys: [['Ctrl/⌘', 'E']], action: 'Inline code (`code`)' },
      { keys: [['Ctrl/⌘', 'Shift', 'X']], action: 'Strikethrough (~~text~~)' },
    ],
  },
  {
    group: 'Everywhere',
    rows: [
      { keys: [['Esc']], action: 'Close a sheet or a menu' },
      { keys: [['↑'], ['↓']], action: 'Move in a menu' },
      { keys: [['Home'], ['End']], action: 'First or last item in a menu' },
      { keys: [['Enter']], action: 'Save a number in Settings' },
    ],
  },
];

function Shortcuts() {
  return (
    <div className="rounded-2xl p-4 flex flex-col gap-3" style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}>
      <h2 className="text-sm font-bold">Keyboard shortcuts</h2>
      <p className="text-[13px] leading-relaxed" style={{ color: 'var(--ink-2)' }}>
        The rating keys 1 to 4 work after the answer shows. Shortcuts do not work while you type in a field.
      </p>
      {SHORTCUTS.map((g) => (
        <div key={g.group} className="flex flex-col">
          <h3 className="text-xs font-semibold pb-1" style={{ color: 'var(--ink-3)' }}>
            {g.group}
          </h3>
          <dl className="shortcut-list">
            {g.rows.map((r) => (
              <div key={r.action} className="shortcut-row">
                <dt className="shortcut-keys">
                  {r.keys.map((combo, i) => (
                    <span key={combo.join('+')} className="inline-flex items-center gap-1">
                      {i > 0 && <span className="shortcut-or">or</span>}
                      {combo.map((k) => (
                        <kbd key={k} className="keycap">
                          {k}
                        </kbd>
                      ))}
                    </span>
                  ))}
                </dt>
                <dd className="text-[13px]">{r.action}</dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </div>
  );
}

export function HelpScreen({ onBack, topic = null }: HelpScreenProps) {
  // A link to one entry: show it when the page shows (the page starts at its top before that).
  const shown = useScreenShown();
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown && topic) target.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [shown, topic]);
  return (
    <section className="w-full max-w-[680px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-4">
      <div className="flex items-center gap-2.5">
        <button className="t-btn icon-only" onClick={onBack} title="Back" aria-label="Back">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <h1 className="text-lg font-bold tracking-tight">Help</h1>
      </div>

      <div className="flex flex-col gap-3">
        {GUIDE_ITEMS.map((item) => (
          <div
            key={item.title}
            id={item.id ? `help-${item.id}` : undefined}
            ref={item.id && item.id === topic ? target : undefined}
            className="help-item rounded-2xl p-4 flex flex-col gap-1.5"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="text-sm font-bold">{item.title}</div>
            <p className="text-[13px] leading-relaxed whitespace-pre-line" style={{ color: 'var(--ink-2)' }}>
              {item.body}
            </p>
          </div>
        ))}
        <Shortcuts />
      </div>
    </section>
  );
}
