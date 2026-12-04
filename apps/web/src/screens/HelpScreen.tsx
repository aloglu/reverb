interface HelpScreenProps {
  onBack: () => void;
}

const GUIDE_ITEMS = [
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
    body: 'A new card, or a card you answer with Again, goes through short learning steps, as in Anki: 1 minute and 10 minutes for new cards, 10 minutes for forgotten cards. When a step ends, the card comes back in the same session. If no other cards are left, it comes back early when its step ends within the learn ahead limit (20 minutes; change it in Settings). Set the limit to 0 to always wait.',
  },
  {
    title: 'Basic vs. Cloze cards',
    body: 'A Basic card has a prompt on the front and the answer on the back. A Cloze card hides one or more words inside a sentence—wrap words in double curly braces like {{look after}} (or highlight text and click "Make blank") to turn them into fill-in-the-blank cards.',
  },
  {
    title: 'Daily limits & study presets',
    body: 'Each stack shows up to 20 new cards and 200 reviews a day; new cards also count toward the review limit. These options live in presets, as in Anki: every stack uses the Default preset until you choose another in Edit Stack. Edit Stack also sets limits for one stack, or for today only. A new day starts at 4 AM.',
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
    title: 'Keyboard shortcuts & gestures',
    body: 'On desktop, press Space to flip and keys 1–4 to rate (Again, Hard, Good, Easy). On mobile or desktop, you can also swipe a flipped card left for Again, right for Good, or far right for Easy.',
  },
];

export function HelpScreen({ onBack }: HelpScreenProps) {
  return (
    <section className="screen-in w-full max-w-[680px] mx-auto px-4 sm:px-9 pt-2 pb-12 flex flex-col gap-4">
      <div className="flex items-center gap-2.5">
        <button className="t-btn icon-only" onClick={onBack} title="Back" aria-label="Back">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <h1 className="text-lg font-bold tracking-tight">Guide &amp; FAQ</h1>
      </div>

      <div className="flex flex-col gap-3">
        {GUIDE_ITEMS.map((item) => (
          <div
            key={item.title}
            className="rounded-2xl p-4 flex flex-col gap-1.5"
            style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
          >
            <div className="text-sm font-bold">{item.title}</div>
            <p className="text-[13px] leading-relaxed" style={{ color: 'var(--ink-2)' }}>
              {item.body}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}
