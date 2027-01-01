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
    body: 'A Basic card has a prompt on the front and the answer on the back. A Cloze card hides one or more words inside a sentence—wrap words in double curly braces like {{look after}} (or highlight text and choose "Hide word") to turn them into fill-in-the-blank cards.',
  },
  {
    id: 'presets',
    title: 'Daily limits & study presets',
    body: [
      'A preset is a set of study options. Many stacks can use the same preset. When you change a preset, you change the options of each stack that uses it.',
      'Each stack uses the Default preset until you choose a different one. To choose a stack\'s preset, open the stack and select Edit Stack. In Edit Stack, you can also set limits for one stack only, or for today only.',
      'The default limits are 20 new cards and 200 reviews a day for each stack. New cards also count toward the review limit.',
      'Max Interval is the longest time that a card can wait before it comes back. A shorter maximum shows the card more often, and gives you more reviews.',
      'Study All shares one limit between all your stacks: the limit of the Default preset. So the number on Today can be smaller than the numbers of your stacks together. For example, two stacks can each have 20 new cards to study, but Study All gives you 20 in total, not 40.',
      'A card that you studied today still counts, also if you deleted it later. To study more, open one stack, or raise New per Day in the Default preset. A new day starts at 4 AM.',
    ].join('\n\n'),
  },
  {
    title: 'FSRS vs. Free Practice',
    body: 'FSRS mode shows only cards due today and updates their schedule when you rate them. Free Practice shuffles all the cards of a stack, with no daily limits, and does not change your FSRS schedule. A card you rate Again comes back later in the session. Stop whenever you want.',
  },
  {
    title: 'Flip vs. Typed recall',
    body: 'Flip mode lets you recall the answer in your head and tap to flip. Typed mode lets you type the answer first and shows a character diff on the back—you still choose your final rating.',
  },
  {
    title: 'Listening to cards (Text to Speech)',
    body: 'Turn on Text to Speech in Settings under Text to Speech to show a speaker button while studying (and pick your own voice when AI voices are enabled). Tap the speaker to hear the visible side at normal speed, or hold it to listen slowly. On phones and tablets, drag the button to the left or right edge to keep it within thumb reach, or drop it back above the card to return it to the header.',
  },
  {
    id: 'formatting',
    title: 'Formatting cards',
    body: [
      'Card fronts and backs support basic Markdown:',
      '- **bold** for bold text, *italic* for italic text, and ~~strike~~ for strikethrough.\n- `code` for inline code, or triple backticks (```) for a multi-line code block with syntax highlighting.\n- [label](https://example.com) for links (tapping a link opens it in a new tab without flipping the card).\n- Start lines with - to make a bullet list, and leave a blank line to separate paragraphs.',
      'You can also hide a word inside a code block, a list or bold text. Headings, tables, numbered lists and math show as plain text.',
      'In the card editor, you can also use Ctrl/⌘+B (bold), Ctrl/⌘+I (italic), Ctrl/⌘+E (inline code), and Ctrl/⌘+Shift+X (strikethrough).',
    ].join('\n\n'),
  },
  {
    title: 'Creating cards and reviewing drafts',
    body: [
      'On Today, choose New Stack or open a stack with its pencil icon. Choose Add Card to write one card at a time.',
      'New cards from assistants go to Drafts by default. Open its review link or choose Drafts, then open a batch. Edit any card, leave it out or keep it for later. Check the stack before adding the cards.',
      'Open Trash in Settings to restore a card, stack or discarded batch before it expires.',
    ].join('\n\n'),
  },
  {
    title: 'Seeing and undoing changes',
    body: [
      'Open History in Settings to see what changed in the last 30 days: cards, stacks, study options and study sessions. It shows your changes and those of your assistants.',
      'Tap a line to see more, for example the text before and after an edit. Undo shows while the change can still be undone.',
    ].join('\n\n'),
  },
  {
    title: 'Connecting an assistant',
    body: [
      'An administrator can enable MCP Server in Settings under Connections. Choose Edit beside Permissions, then copy the server URL to your assistant. Check its return address before connecting.',
      'Permissions apply to all your stacks and assistants. Off blocks an action. Ask requests approval in your assistant or in reverb. An assistant can answer its own forms. Allow skips approval.',
      'An assistant can put images from the web on your cards. It sends the link, and reverb downloads the image once and keeps a copy. You can check the links before the download and the images in Drafts.',
      'Turn on Add cards directly to let assistants skip Drafts. You can still ask them to send drafts for review.',
      'Open History in Settings to check what an assistant changed and undo it. Open Assistants to disconnect an assistant and revoke its access.'
    ].join('\n\n'),
  },
  {
    title: 'Read-only links',
    body: [
      'A read-only link lets a device, website or script read your cards. It cannot change them. Open Read-only Links in Settings under Connections, choose which stacks to share and copy the address.',
      'Anyone with the address can read these cards, so keep it secret. Replace gives the link a new address. Access switches the link off and on.',
    ].join('\n\n'),
  },
  {
    id: 'backups',
    title: 'Backups and stack files',
    body: [
      'A backup is one zip file with all members, stacks, cards, study history and images. It includes drafts and Trash. Assistant connections are excluded. Only the admin can make and restore backups, in Settings under Data.',
      'Automatic backups are saved at 3\u00A0AM, each day or each week. Keep sets how many backups stay; older ones are deleted. Open Saved Backups to download a saved backup, or export one from time to time and keep it on another device.',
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
      { keys: [['R']], action: 'Read card aloud (hold for slow)' },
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
