import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, type CardItem, type StackSummary } from '../lib/api';
import { playClick } from '../lib/sound';

interface IndexScreenProps {
  stack: StackSummary;
  allStacks: StackSummary[];
  onBack: () => void;
  onChanged: () => Promise<void>;
  onToast: (msg: string) => void;
}

export function IndexScreen({ stack, allStacks, onBack, onChanged, onToast }: IndexScreenProps) {
  const [cards, setCards] = useState<CardItem[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const format = file.name.toLowerCase().endsWith('.csv') ? 'csv' : 'json';
    const content = await file.text();
    try {
      const res = await apiFetch<{ imported: number }>(
        `/api/transfer/stacks/${encodeURIComponent(stack.id)}/import`,
        {
          method: 'POST',
          body: JSON.stringify({ format, content }),
        },
      );
      playClick(520);
      await loadCards();
      await onChanged();
      onToast(`Imported ${res.imported} card${res.imported === 1 ? '' : 's'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Import failed');
    }
  }

  const loadCards = useCallback(async () => {
    const params = new URLSearchParams({ stackId: stack.id });
    if (query.trim()) params.set('q', query.trim());
    const data = await apiFetch<{ cards: CardItem[] }>(`/api/cards?${params.toString()}`);
    setCards(data.cards);
  }, [query, stack.id]);

  useEffect(() => {
    loadCards();
  }, [loadCards]);

  const selectedIds = Object.entries(selected)
    .filter(([, v]) => v)
    .map(([k]) => k);

  async function runBatch(action: 'suspend' | 'unsuspend' | 'delete' | 'move' | 'tag') {
    if (selectedIds.length === 0) return;
    let body: Record<string, unknown> = { cardIds: selectedIds, action };
    if (action === 'tag') {
      const tag = window.prompt('Add tag to selected cards:');
      if (!tag?.trim()) return;
      body.tag = tag.trim();
    } else if (action === 'move') {
      const other = allStacks.find((s) => s.id !== stack.id);
      if (!other) {
        onToast('Create another stack first to move cards');
        return;
      }
      body.stackId = other.id;
    }

    await apiFetch('/api/cards/batch', { method: 'POST', body: JSON.stringify(body) });
    playClick(460);
    setSelected({});
    await loadCards();
    await onChanged();
    onToast(`Updated ${selectedIds.length} card${selectedIds.length === 1 ? '' : 's'}`);
  }

  return (
    <section className="w-full max-w-[760px] mx-auto px-4 sm:px-9 pt-2 pb-10 flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <button className="t-btn" onClick={onBack}>
          ← Back
        </button>
        <input
          className="flex-1 h-[34px] rounded-xl px-3 text-sm outline-none"
          style={{ background: 'var(--surface)', border: '1px solid var(--line)', color: 'var(--ink)' }}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Search ${stack.name}…`}
          type="search"
        />
        <button
          className="t-btn"
          onClick={() => {
            const anyUnselected = cards.some((c) => !selected[c.id]);
            const next: Record<string, boolean> = {};
            if (anyUnselected) cards.forEach((c) => (next[c.id] = true));
            setSelected(next);
          }}
        >
          All
        </button>
      </div>

      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="text-sm font-bold">{stack.name}</div>
        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.csv,application/json,text/csv"
            className="hidden"
            onChange={handleImportFile}
          />
          <button className="t-btn" style={{ height: 30, fontSize: 12 }} onClick={() => fileInputRef.current?.click()}>
            Import
          </button>
          <a
            className="t-btn"
            style={{ height: 30, fontSize: 12, textDecoration: 'none' }}
            href={`/api/transfer/stacks/${encodeURIComponent(stack.id)}/export?format=json`}
          >
            JSON
          </a>
          <a
            className="t-btn"
            style={{ height: 30, fontSize: 12, textDecoration: 'none' }}
            href={`/api/transfer/stacks/${encodeURIComponent(stack.id)}/export?format=csv`}
          >
            CSV
          </a>
        </div>
      </div>

      <div
        className="rounded-2xl overflow-hidden"
        style={{ background: 'var(--surface)', border: '1px solid var(--line)', boxShadow: 'var(--card-shadow)' }}
      >
        {cards.length === 0 ? (
          <div className="p-8 text-center text-sm" style={{ color: 'var(--ink-2)' }}>
            No cards in this stack yet.
          </div>
        ) : (
          cards.map((card) => (
            <div
              key={card.id}
              className="flex items-center gap-3 px-4 py-3 border-b last:border-b-0"
              style={{
                borderColor: 'var(--line)',
                background: selected[card.id] ? 'var(--accent-soft)' : 'transparent',
                opacity: card.suspended ? 0.55 : 1,
              }}
            >
              <input
                type="checkbox"
                checked={!!selected[card.id]}
                onChange={() => {
                  playClick(360, 0.02);
                  setSelected((prev) => ({ ...prev, [card.id]: !prev[card.id] }));
                }}
              />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold truncate">{card.front}</div>
                <div className="text-xs truncate" style={{ color: 'var(--ink-2)' }}>
                  {card.back || (card.tags.length > 0 ? card.tags.map((t) => `#${t}`).join(' ') : 'Cloze card')}
                </div>
              </div>
              <span
                className="text-xs font-semibold tabular-nums shrink-0"
                style={{ color: card.isDue ? 'var(--accent)' : 'var(--ink-3)' }}
              >
                {card.dueLabel}
              </span>
            </div>
          ))
        )}
      </div>

      {selectedIds.length > 0 && (
        <div
          className="rounded-2xl px-4 py-2.5 flex items-center justify-between gap-2 flex-wrap"
          style={{ background: 'var(--ink)', color: 'var(--surface)' }}
        >
          <span className="text-xs font-semibold">{selectedIds.length} selected</span>
          <div className="flex items-center gap-1.5 flex-wrap">
            <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => runBatch('tag')}>
              Tag
            </button>
            <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => runBatch('move')}>
              Move
            </button>
            <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => runBatch('suspend')}>
              Suspend
            </button>
            <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => runBatch('delete')}>
              Delete
            </button>
            <button className="t-btn" style={{ height: 28, fontSize: 12 }} onClick={() => setSelected({})}>
              Clear
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
