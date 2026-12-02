import type { StackSummary } from '../lib/api';

interface StatsScreenProps {
  stacks: StackSummary[];
  onStudyStack: (stackId: string) => void;
}

export function StatsScreen({ stacks, onStudyStack }: StatsScreenProps) {
  const totalCards = stacks.reduce((sum, s) => sum + s.totalCards, 0);
  const totalDue = stacks.reduce((sum, s) => sum + s.dueCount, 0);

  return (
    <section className="w-full max-w-[720px] mx-auto px-4 sm:px-9 pt-2 pb-10 flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-2.5">
        <div className="rounded-2xl p-3.5" style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}>
          <div className="text-[22px] font-bold tabular-nums leading-tight">{totalCards}</div>
          <div className="text-xs font-semibold mt-1" style={{ color: 'var(--ink-2)' }}>Cards</div>
        </div>
        <div className="rounded-2xl p-3.5" style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}>
          <div className="text-[22px] font-bold tabular-nums leading-tight">{totalDue}</div>
          <div className="text-xs font-semibold mt-1" style={{ color: 'var(--ink-2)' }}>Due Now</div>
        </div>
        <div className="rounded-2xl p-3.5" style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}>
          <div className="text-[22px] font-bold tabular-nums leading-tight">{stacks.length}</div>
          <div className="text-xs font-semibold mt-1" style={{ color: 'var(--ink-2)' }}>Stacks</div>
        </div>
      </div>

      <div className="rounded-2xl p-4 flex flex-col gap-3" style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}>
        <div className="text-sm font-bold">Stacks</div>
        {stacks.length === 0 ? (
          <div className="text-xs" style={{ color: 'var(--ink-2)' }}>
            Create a stack and review cards to see detailed retention, 7-day forecast, and activity stats (coming in M4).
          </div>
        ) : (
          stacks.map((s) => (
            <button
              key={s.id}
              className="flex items-center justify-between text-left border-0 bg-transparent py-1.5 cursor-pointer"
              style={{ color: 'var(--ink)' }}
              onClick={() => onStudyStack(s.id)}
            >
              <span className="text-sm font-semibold">{s.name}</span>
              <span className="text-xs tabular-nums" style={{ color: 'var(--ink-2)' }}>
                {s.dueCount > 0 ? `${s.dueCount} due` : 'clear'} · {s.totalCards} cards
              </span>
            </button>
          ))
        )}
      </div>
    </section>
  );
}
