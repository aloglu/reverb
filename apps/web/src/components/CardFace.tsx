import { parseCloze } from '@reverb/shared';
import type { CardType } from '@reverb/shared';

/** What a card face needs: the study queue and the Create preview both give this. */
export interface CardFaceData {
  cardType: CardType;
  front: string;
  back: string;
  frontImageId: string | null;
  backImageId: string | null;
}

/* The content of a study card's two faces. Study and the Create preview use the
   same code, so the preview shows exactly what study will show. */

export function CardFrontContent({ card }: { card: CardFaceData }) {
  const img = card.frontImageId ? (
    <img
      src={`/api/media/${encodeURIComponent(card.frontImageId)}`}
      alt=""
      className="max-h-[160px] sm:max-h-[210px] max-w-full rounded-xl object-contain"
      style={{ border: '1px solid var(--line)' }}
      draggable={false}
    />
  ) : null;

  if (card.cardType !== 'cloze') {
    return (
      <div className="w-full flex flex-col items-center gap-3">
        {img}
        <div className="max-w-[38ch] text-2xl sm:text-[28px] font-bold tracking-tight leading-snug whitespace-pre-line">
          {card.front}
        </div>
      </div>
    );
  }
  const segs = parseCloze(card.front);
  return (
    <div className="w-full flex flex-col items-center gap-3">
      {img}
      <div className="max-w-[42ch] text-xl sm:text-[22px] font-medium leading-relaxed whitespace-pre-line">
        {segs.map((seg, i) =>
          seg.type === 'text' ? (
            <span key={i}>{seg.value}</span>
          ) : (
            <span key={i} className="cloze-slot" aria-label="blank" />
          ),
        )}
      </div>
    </div>
  );
}

export function CardBackContent({ card }: { card: CardFaceData }) {
  const backImg = card.backImageId ? (
    <img
      src={`/api/media/${encodeURIComponent(card.backImageId)}`}
      alt=""
      className="max-h-[155px] sm:max-h-[200px] max-w-full rounded-xl object-contain"
      style={{ border: '1px solid var(--line)' }}
      draggable={false}
    />
  ) : null;

  if (card.cardType === 'cloze') {
    const segs = parseCloze(card.front);
    return (
      <div className="w-full flex flex-col items-center gap-3.5">
        <div className="max-w-[42ch] text-base sm:text-lg font-medium leading-relaxed whitespace-pre-line" style={{ color: 'var(--ink-2)' }}>
          {segs.map((seg, i) =>
            seg.type === 'text' ? (
              <span key={i}>{seg.value}</span>
            ) : (
              <span
                key={i}
                className="font-bold px-1.5 py-0.5 rounded-md mx-0.5"
                style={{ color: 'var(--accent)', background: 'var(--accent-soft)' }}
              >
                {seg.value}
              </span>
            ),
          )}
        </div>
        {(card.back || backImg) && (
          <>
            <div className="w-12 h-px" style={{ background: 'var(--line-strong)' }} />
            {backImg}
            {card.back && (
              <div className="max-w-[42ch] text-[17px] sm:text-xl font-bold leading-snug whitespace-pre-line" style={{ color: 'var(--ink)' }}>
                {card.back}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col items-center gap-3.5">
      <div className="max-w-[42ch] text-sm font-medium leading-snug whitespace-pre-line" style={{ color: 'var(--ink-3)' }}>
        {card.front}
      </div>
      <div className="w-12 h-px" style={{ background: 'var(--line-strong)' }} />
      {backImg}
      {card.back && (
        <div className="max-w-[40ch] text-xl sm:text-2xl font-bold tracking-tight leading-snug whitespace-pre-line" style={{ color: 'var(--ink)' }}>
          {card.back}
        </div>
      )}
    </div>
  );
}

/** One line of card text: hidden words show marked, without the {{ }} of the editor. */
export function ClozeText({ text }: { text: string }) {
  return (
    <>
      {parseCloze(text).map((seg, i) =>
        seg.type === 'text' ? (
          <span key={i}>{seg.value}</span>
        ) : (
          <span key={i} className="cloze-mark">
            {seg.value}
          </span>
        ),
      )}
    </>
  );
}
