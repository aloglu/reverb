import { useEffect, useRef, useState } from 'react';
import type { ApprovalPreview, ApprovalReview } from '@reverb/shared';
import { ApiError, apiFetch, type PublicUser } from '../lib/api';
import { useHeightChange } from '../lib/motion';
import { playClick } from '../lib/sound';
import { Select } from '../components/Select';
import { ConnectionPage, ShowAll } from './ConnectionPage';

type Images = Extract<ApprovalPreview, { kind: 'images' }>;
/** The whole links show: the site alone does not say what the assistant sends to it. */
function ImageList({ images }: Pick<Images, 'images'>) {
  return (
    <>
      <ol className="approval-images" tabIndex={0} aria-label="Images">
        {images.map((image, i) => (
          <li key={i}>
            <div className="approval-front">{image.front || 'Picture card'}</div>
            <div>
              {image.side === 'front' ? 'Front' : 'Back'}
              {image.replaces && ' · Replaces the image there'}
            </div>
            <bdi>{image.url}</bdi>
          </li>
        ))}
      </ol>
      <p className="connect-note">reverb downloads {images.length === 1 ? 'the image' : 'the images'} once and keeps a copy.</p>
    </>
  );
}

function CardList({ preview }: { preview: Exclude<ApprovalPreview, Images> }) {
  const [expanded, toggle] = useState(false);
  const reveal = useRef<HTMLDivElement>(null);
  useHeightChange(reveal, expanded);
  const stack =
    preview.kind === 'stack'
      ? preview.stack
      : preview.cards.length > 0 && preview.cards.every((c) => c.stack === preview.cards[0].stack)
        ? preview.cards[0].stack
        : null;
  const count = preview.kind === 'stack' ? preview.fronts.length : preview.cards.length;
  const single = preview.kind === 'cards' && count === 1 ? preview.cards[0] : null;
  return (
    <>
      <dl className="approval-details">
        {stack && (
          <div>
            <dt>Stack</dt>
            <dd>{stack}</dd>
          </div>
        )}
        {preview.kind === 'cards' && preview.destination && (
          <div>
            <dt>To</dt>
            <dd>{preview.destination}</dd>
          </div>
        )}
        {single ? (
          <>
            <div>
              <dt>Front</dt>
              <dd>{single.front}</dd>
            </div>
            <div>
              <dt>Back</dt>
              <dd>{single.back || '—'}</dd>
            </div>
            {single.hint && (
              <div>
                <dt>Hint</dt>
                <dd>{single.hint}</dd>
              </div>
            )}
          </>
        ) : (
          <div>
            <dt>Cards</dt>
            <dd className="approval-count">
              {count}
              {count > 0 && (
                <ShowAll controls="card-reveal" expanded={expanded} toggle={toggle}>
                  {expanded ? 'Hide' : 'Show all'}
                </ShowAll>
              )}
            </dd>
          </div>
        )}
      </dl>
      <div id="card-reveal" ref={reveal} inert={!expanded} aria-hidden={!expanded}>
        {!single && count > 0 && (
          <ol tabIndex={0} aria-label="Cards">
            {preview.kind === 'stack'
              ? preview.fronts.map((front, i) => <li key={i}>{front}</li>)
              : preview.cards.map((card, i) => (
                  <li key={i}>
                    {!stack && <b>{card.stack} · </b>}
                    {card.front}
                    {preview.action === 'add' && (
                      <>
                        <div>{card.back}</div>
                        {card.hint && <div>Hint · {card.hint}</div>}
                      </>
                    )}
                  </li>
                ))}
          </ol>
        )}
      </div>
      {preview.retention !== undefined && (
        <p className="connect-note">
          You can restore{' '}
          {preview.kind === 'stack'
            ? 'this stack and its cards'
            : single
              ? 'this card from Trash'
              : 'these cards from Trash'}{' '}
          for {preview.retention} {preview.retention === 1 ? 'day' : 'days'}.
        </p>
      )}
    </>
  );
}

type Answer = { added?: number; failed?: number };
function requestCopy(approval: ApprovalReview): {
  title: string;
  confirm: string;
  /** While the answer takes time. */
  busy?: string;
  done: string | ((answer: Answer) => string);
} {
  const p = approval.preview;
  if (p?.kind === 'images') {
    const one = p.images.length === 1;
    return {
      title: one ? 'Add this image?' : `Add these ${p.images.length} images?`,
      confirm: one ? 'Add Image' : 'Add Images',
      busy: 'Adding…',
      done: ({ added = 0, failed = 0 }) =>
        failed === 0
          ? one ? 'Image added' : 'Images added'
          : added === 0
            ? one ? 'The image could not be added' : 'The images could not be added'
            : `Added ${added} of ${added + failed} images`,
    };
  }
  if (p?.kind === 'stack')
    return { title: 'Move this stack to Trash?', confirm: 'Move to Trash', done: 'Stack moved to Trash' };
  if (p?.action === 'trash') {
    const subject = p.cards.length === 1 ? 'this card' : 'these ' + p.cards.length + ' cards';
    return {
      title: 'Move ' + subject + ' to Trash?',
      confirm: 'Move to Trash',
      done: p.cards.length === 1 ? 'Card moved to Trash' : 'Cards moved to Trash',
    };
  }
  return { title: 'Review request', confirm: 'Approve', done: 'Request approved' };
}

function Review({ approval }: { approval: ApprovalReview }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [failed, setFailed] = useState(0);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const [hour, remember] = useState(false);
  const [rating, rate] = useState(approval.suggested ? String(approval.suggested) : '');
  const body = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useHeightChange(body, result);
  const copy = requestCopy(approval);
  const preview = approval.preview;
  useEffect(() => {
    if (result) {
      title.current?.focus({ preventScroll: true });
      return;
    }
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, approval.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [approval.expiresAt, result]);
  async function decide(allow: boolean) {
    if (busy || result || expired) return;
    if (Date.now() >= approval.expiresAt) {
      setExpired(true);
      return;
    }
    setBusy(true);
    setError('');
    playClick(allow ? 420 : 320);
    try {
      const answer = await apiFetch<Answer>('/api/approvals/' + encodeURIComponent(approval.id), {
        method: 'POST',
        body: JSON.stringify({ allow, hour: allow && hour, rating: allow && rating ? Number(rating) : undefined }),
      });
      setFailed(answer.failed ?? 0);
      setResult(!allow ? 'Request declined' : typeof copy.done === 'string' ? copy.done : copy.done(answer));
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && [401, 403, 404, 409].includes(e.status)) setExpired(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div ref={body} className="approval-body">
      {result ? (
        <>
          <h1 tabIndex={-1} ref={title}>
            {result}
          </h1>
          <p>
            {failed > 0 && (
              <>
                <bdi>{approval.name}</bdi> gets the reason and can try another link.{' '}
              </>
            )}
            You can close this page and return to <bdi>{approval.name}</bdi>.
          </p>
        </>
      ) : (
        <>
          <h1>{copy.title}</h1>
          <p>
            Requested by{' '}
            <strong>
              <bdi>{approval.name}</bdi>
            </strong>{' '}
            (<bdi>{approval.domain}</bdi>)
          </p>
          <div className="connect-heading approval-heading">
            <h2>{preview?.kind === 'images' ? 'Images' : preview?.kind === 'stack' ? 'Stack details' : preview ? 'Card details' : 'Request details'}</h2>
            {!expired && (
              <time dateTime={new Date(approval.expiresAt).toISOString()}>
                Request expires at{' '}
                {new Date(approval.expiresAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
              </time>
            )}
          </div>
          {(!preview || (preview.kind === 'cards' && preview.action !== 'trash')) && (
            <p className="approval-summary">
              <strong>{approval.summary}</strong>
            </p>
          )}
          {preview?.kind === 'images' ? (
            <ImageList images={preview.images} />
          ) : preview ? (
            <CardList preview={preview} />
          ) : (
            approval.details &&
            approval.details !== '{}' && <pre className="connection-details">{approval.details}</pre>
          )}
          {approval.rating && (
            <div className="mt-4">
              <Select
                kind="field"
                ariaLabel="Your rating"
                value={rating}
                onChange={rate}
                disabled={busy || expired}
                options={['Choose a rating', 'Again', 'Hard', 'Good', 'Easy'].map((label, i) => ({
                  label,
                  value: i ? String(i) : '',
                }))}
              />
            </div>
          )}
          {approval.canRemember && (
            <label className="approval-hour">
              <input
                className="t-check"
                type="checkbox"
                checked={hour}
                disabled={busy || expired}
                onChange={(e) => remember(e.target.checked)}
              />
              Allow this action on the same stacks or draft batches for one hour
            </label>
          )}
          {(expired || error) && (
            <p role="alert" className="mt-4">
              {error || 'This request expired.'}
            </p>
          )}
          <footer>
            <button className="t-btn" disabled={busy || expired} onClick={() => decide(false)}>
              Decline
            </button>
            <button
              className="t-btn primary"
              disabled={busy || expired || (approval.rating && !rating)}
              onClick={() => decide(true)}
            >
              {(busy && copy.busy) || copy.confirm}
            </button>
          </footer>
        </>
      )}
    </div>
  );
}

export function ApprovalScreen({ request, user }: { request: string; user: PublicUser }) {
  const [approval, setApproval] = useState<ApprovalReview>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!/^[\w-]{1,128}$/.test(request)) {
      setError('Invalid approval link. Start again from your assistant.');
      return;
    }
    const controller = new AbortController();
    void apiFetch<ApprovalReview>('/api/approvals/' + encodeURIComponent(request), { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.userId !== user.id || data.id !== request)
          setError('Your account changed. Reload to review this request.');
        else setApproval(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [request, user.id]);
  return (
    <ConnectionPage user={user}>
      {error ? (
        <p role="alert" className="mt-5">
          {error}
        </p>
      ) : approval ? (
        <Review approval={approval} />
      ) : (
        <p className="mt-5" role="status">
          Loading…
        </p>
      )}
    </ConnectionPage>
  );
}
