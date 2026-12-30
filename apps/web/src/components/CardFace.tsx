import type { CardType } from '@reverb/shared';
import { ZoomImage } from './ZoomImage';
import { RichCloze, RichText } from './RichText';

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
    <ZoomImage
      src={`/api/media/${encodeURIComponent(card.frontImageId)}`}
      className="max-h-[160px] sm:max-h-[210px] max-w-full rounded-xl object-contain"
    />
  ) : null;

  if (card.cardType !== 'cloze') {
    return (
      <div className="w-full flex flex-col items-center gap-3">
        {img}
        <RichText text={card.front} className="max-w-[38ch] text-2xl sm:text-[28px] font-medium tracking-tight leading-snug" />
      </div>
    );
  }
  return (
    <div className="w-full flex flex-col items-center gap-3">
      {img}
      <RichCloze
        front={card.front}
        className="max-w-[42ch] text-xl sm:text-[22px] font-medium leading-relaxed"
        word={() => <span className="cloze-slot" aria-label="blank" />}
      />
    </div>
  );
}

export function CardBackContent({ card }: { card: CardFaceData }) {
  const backImg = card.backImageId ? (
    <ZoomImage
      src={`/api/media/${encodeURIComponent(card.backImageId)}`}
      className="max-h-[155px] sm:max-h-[200px] max-w-full rounded-xl object-contain"
    />
  ) : null;

  if (card.cardType === 'cloze') {
    return (
      <div className="w-full flex flex-col items-center gap-3.5">
        <div className="max-w-[42ch] text-base sm:text-lg font-medium leading-relaxed" style={{ color: 'var(--ink-2)' }}>
          <RichCloze
            front={card.front}
            word={(value) => (
              <span
                className="font-bold px-1.5 py-0.5 rounded-md mx-0.5"
                style={{ color: 'var(--accent)', background: 'var(--accent-soft)' }}
              >
                {value}
              </span>
            )}
          />
        </div>
        {(card.back || backImg) && (
          <>
            <div className="w-12 h-px" style={{ background: 'var(--line-strong)' }} />
            {backImg}
            {card.back && (
              <RichText text={card.back} className="max-w-[42ch] text-[17px] sm:text-xl font-medium leading-snug" />
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col items-center gap-3.5">
      <div className="max-w-[42ch] text-sm font-medium leading-snug" style={{ color: 'var(--ink-3)' }}>
        <RichText text={card.front} />
      </div>
      <div className="w-12 h-px" style={{ background: 'var(--line-strong)' }} />
      {backImg}
      {card.back && (
        <RichText text={card.back} className="max-w-[40ch] text-xl sm:text-2xl font-medium tracking-tight leading-snug" />
      )}
    </div>
  );
}
