import { CardBackContent, CardFrontContent, type CardFaceData } from './CardFace';

interface CardPreviewProps {
  card: CardFaceData;
  /** The side on view: it follows the field that has focus. */
  side: 'front' | 'back';
  onSideChange: (side: 'front' | 'back') => void;
}

/**
 * A live view of the card in the form, drawn with the same code as study.
 * A click on the card or on the side buttons turns it over with the study flip.
 */
export function CardPreview({ card, side, onSideChange }: CardPreviewProps) {
  const empty = !card.front.trim() && !card.frontImageId;
  const shown: CardFaceData = empty ? { ...card, cardType: 'basic', front: 'Your card' } : card;
  const flipped = side === 'back';

  return (
    <aside className="card-preview" aria-label="Card preview">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-semibold" style={{ color: 'var(--ink-2)' }}>
          Preview
        </div>
        <div className="preview-side" role="group" aria-label="Preview side" data-side={side}>
          <span className="preview-side-thumb" aria-hidden="true" />
          {(['front', 'back'] as const).map((s) => (
            <button
              key={s}
              type="button"
              className={`preview-side-tab ${side === s ? 'active' : ''}`}
              aria-pressed={side === s}
              onClick={() => onSideChange(s)}
            >
              {s === 'front' ? 'Front' : 'Back'}
            </button>
          ))}
        </div>
      </div>
      <button
        type="button"
        className="card-preview-stage"
        aria-label={flipped ? 'Show the front' : 'Show the back'}
        onClick={() => onSideChange(flipped ? 'front' : 'back')}
      >
        <div className={`card-flipper ${flipped ? 'flipped' : ''}`}>
          <div className={`card-face card-front ${empty ? 'is-empty' : ''}`} aria-hidden={flipped}>
            <CardFrontContent card={shown} />
          </div>
          <div className="card-face card-back" aria-hidden={!flipped}>
            <CardBackContent card={shown} />
          </div>
        </div>
      </button>
    </aside>
  );
}
