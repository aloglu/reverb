import { useSyncExternalStore } from 'react';
import type { DraftStyle } from '@reverb/shared';
import { apiFetch, ApiError } from './api';

export interface Draft {
  revision?: number;
  later?: boolean;
  unfinished?: boolean;
  id: string;
  front: string;
  back: string;
  hint: string;
  /** The hint line shows (and is saved). Off keeps its words for later. */
  hintOn: boolean;
  frontImageId: string | null;
  backImageId: string | null;
  /** Left out: stays in the list, is not added. */
  off: boolean;
  /** Refresh the row when words change outside the editor. */
  rev: number;
}

export interface BoardChoices {
  notes: string;
  style: DraftStyle;
  stackId: string | null;
  /** The name of a stack that is not made yet. */
  newStackName: string | null;
}

export interface Board extends BoardChoices {
  conflict?: boolean;
  offline?: boolean;
  batchId?: string;
  source?: string;
  revision?: number;
  title?: string;
  missingStack?: boolean;
  elsewhere?: number;
  repeats?: number;
  note: { text: string; tone: 'info' | 'error' } | null;
  canUndo: boolean;
  drafts: Draft[];
  /** False until the server has answered once. */
  loaded: boolean;
}

type ServerBoard = Omit<Board, 'loaded' | 'drafts'> & { drafts: Omit<Draft, 'rev'>[] };
type DraftPatch = Partial<Omit<Draft, 'id' | 'rev'>>;

const EMPTY: Board = {
  notes: '',
  style: 'mixed',
  stackId: null,
  newStackName: null,
  note: null,
  canUndo: false,
  drafts: [],
  loaded: false,
};
/** Typing is saved after a short rest. */
const SAVE_MS = 500;

let board: Board = EMPTY;
let batchId = 'main';
export function hasDraftEdits() {
  return edits.size > 0 || Object.keys(choices).length > 0;
}
function endpoint(part = '') {
  return '/api/library/drafts/' + encodeURIComponent(batchId) + (part ? '/items' + part : '/target');
}
export function draftsChanged() {
  window.dispatchEvent(new Event('drafts-changed'));
}
export async function selectBatch(id: string, signal?: AbortSignal) {
  await saveBoard();
  if (batchId === id && board.loaded && (board.conflict || hasDraftEdits())) return;
  if (edits.size || Object.keys(choices).length) throw new Error('Save your current changes before switching.');
  const gen = generation;
  const server = await apiFetch<ServerBoard>('/api/library/drafts/' + encodeURIComponent(id));
  if (signal?.aborted) return;
  if (gen !== generation || edits.size || Object.keys(choices).length) throw new Error('Try opening the batch again.');
  generation++;
  reset(false);
  batchId = id;
  apply(server);
}
/**
 * An assistant or another device changed the open batch: show it as it is now.
 * What the user typed and did not save yet stays.
 */
export async function refreshBoard(): Promise<void> {
  const gen = generation;
  if (batchId === 'main' || !board.loaded || board.conflict) return;
  await inOrder(async () => {
    if (gen !== generation || board.conflict) return;
    const server = await apiFetch<ServerBoard>('/api/library/drafts/' + encodeURIComponent(batchId));
    if (gen === generation) apply(server);
  });
}
export function resetBatch() {
  generation++;
  batchId = 'main';
  reset(false);
}

/** A new user, or signed out: answers for the old one are dropped. */
let generation = 0;
const listeners = new Set<() => void>();
function set(next: Board) {
  if (next === board) return;
  board = next;
  listeners.forEach((l) => l());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const read = () => board;
/** The board now: a screen's own copy can be from before its last request. */
export const currentBoard = read;
export const useDraftBoard = (): Board => useSyncExternalStore(subscribe, read);

// ---------- What the user changed and the server does not have yet ----------
let choices: Partial<BoardChoices> = {};
type Destination = Pick<BoardChoices, 'stackId' | 'newStackName'>;
let originalTarget: Destination | undefined;
function choose(patch: Partial<BoardChoices>) {
  originalTarget ??= { stackId: board.stackId, newStackName: board.newStackName };
  choices = { ...choices, ...patch };
}
const edits = new Map<string, DraftPatch>();
let saveTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Requests go one after the other. So an answer never comes from before a change that was
 * sent, and what is still unsent is laid over it.
 */
let queue: Promise<unknown> = Promise.resolve();
function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work);
  queue = next.catch(() => undefined);
  return next;
}

function apply(server: ServerBoard, retryTarget = false) {
  if (board.conflict) return;
  const before = new Map(board.drafts.map((d) => [d.id, d]));
  const drafts = server.drafts.map((d) => {
    const old = before.get(d.id);
    if (!old) return { ...d, rev: 0 };
    // Refreshes and saves run in order. Only edits still waiting to be saved win.
    // Keep an older revision for a conflicting edit so its save reports the conflict.
    const patch = edits.get(d.id);
    const next = !patch ? d : old.revision === d.revision ? { ...d, ...patch } : old;
    const same = old.front === next.front && old.back === next.back && old.hint === next.hint;
    return { ...next, rev: same ? old.rev : old.rev + 1 };
  });
  for (const d of board.drafts) if (edits.has(d.id) && !drafts.some((r) => r.id === d.id)) drafts.push(d);
  const revision = !retryTarget && Object.keys(choices).length && board.loaded ? board.revision : server.revision;
  set({
    ...server,
    revision,
    ...choices,
    drafts,
    loaded: true,
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => void saveBoard());
  window.addEventListener('pagehide', () => void saveBoard(true));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) void saveBoard(true);
  });
}
// ---------- Changes by the user ----------
function saveSoon() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveBoard(), SAVE_MS);
}

/** Send what is not saved yet. `leaving`: the page may close, so the request must outlive it. */
export function saveBoard(leaving = false): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  if (board.conflict) return Promise.resolve();
  if (Object.keys(choices).length === 0 && edits.size === 0) return Promise.resolve();
  const gen = generation;
  return inOrder(async () => {
    if (gen !== generation) return;
    const send = async (url: string, patch: object, done: (board?: ServerBoard) => void, target?: Destination) => {
      const request = (data: object) => {
        const body = JSON.stringify(data);
        // The browser takes at most 64 KB for a request that outlives its page.
        return apiFetch<{ board?: ServerBoard }>(url, {
          method: 'PATCH',
          body,
          keepalive: leaving && body.length < 20_000,
        });
      };
      let answer: { board?: ServerBoard };
      try {
        answer = await request(patch).catch(async (err) => {
          if (!target || leaving || gen !== generation || !(err instanceof ApiError) || err.status !== 409) throw err;
          // Images also change the batch revision. Retry once if the destination did not change.
          const server = await apiFetch<ServerBoard>('/api/library/drafts/' + encodeURIComponent(batchId));
          if (gen !== generation || server.stackId !== target.stackId || server.newStackName !== target.newStackName)
            throw err;
          apply(server, true);
          return request({ ...patch, revision: server.revision });
        });
      } catch (err) {
        // No connection: it stays here and goes with the next save. Refused: it would be refused again.
        if (err instanceof ApiError && err.status === 0) {
          if (gen === generation) set({ ...board, offline: true });
          return;
        }
        if (gen === generation) {
          const conflict = err instanceof ApiError && (err.status === 409 || err.status === 404);
          set({ ...board, conflict, note: problem(err) });
        }
        return;
      }
      if (gen === generation) done(answer.board);
    };
    // The drafts first: a new stack is compared with their newest words.
    for (const [id, patch] of [...edits]) {
      if (gen !== generation || board.conflict) return;
      const revision = board.drafts.find((d) => d.id === id)?.revision;
      await send(endpoint('/' + encodeURIComponent(id)), { ...patch, revision }, () => {
        if (revision)
          set({ ...board, drafts: board.drafts.map((d) => (d.id === id ? { ...d, revision: revision + 1 } : d)) });
        const left = Object.entries(edits.get(id) ?? {}).filter(([k, v]) => patch[k as keyof DraftPatch] !== v);
        if (left.length > 0) edits.set(id, Object.fromEntries(left));
        else edits.delete(id);
      });
    }
    if (gen !== generation || board.conflict) return;
    const sent = choices;
    if (Object.keys(sent).length > 0) {
      await send(endpoint(), { ...sent, revision: board.revision }, (server) => {
        // A newer choice starts from the destination that just saved. Keep both fields together.
        if (choices === sent) {
          choices = {};
          originalTarget = undefined;
        } else if (server) {
          originalTarget = { stackId: server.stackId, newStackName: server.newStackName };
        }
        // Another stack: drafts that it has already are left out now.
        if (server) {
          set({ ...board, revision: server.revision });
          apply(server);
          draftsChanged();
        }
      }, originalTarget);
    }
    if (gen === generation && board.offline && !hasDraftEdits()) set({ ...board, offline: false });
  });
}

/** The destination stack. */
export function editBoard(patch: Partial<BoardChoices>) {
  const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => board[k as keyof BoardChoices] !== v));
  if (Object.keys(changed).length === 0) return;
  // Keep the ID and proposed name together if a refresh brings a different destination.
  choose(patch);
  set({ ...board, ...changed });
  saveSoon();
}

export function editDraft(id: string, patch: DraftPatch) {
  const draft = board.drafts.find((d) => d.id === id);
  if (!draft) return;
  // Recheck the destination for duplicates when a deferred draft returns.
  if (draft.later && patch.later === false && !patch.off && board.stackId)
    choose({ stackId: board.stackId });
  edits.set(id, { ...edits.get(id), ...patch });
  set({ ...board, drafts: board.drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)) });
  saveSoon();
}

// ---------- Actions ----------
let recovery: { data: string; requestId: string } | undefined;
export async function recoverBoard() {
  const gen = generation;
  if (!board.conflict) return;
  const { notes, style, stackId, newStackName, drafts } = board;
  const fields = { notes, style, stackId, newStackName, drafts };
  const data = JSON.stringify(fields);
  if (recovery?.data !== data) recovery = { data, requestId: crypto.randomUUID() };
  const { id } = await apiFetch<{ id: string }>('/api/library/drafts/copy', {
    method: 'POST',
    body: JSON.stringify({ ...fields, requestId: recovery.requestId }),
  });
  const server = await apiFetch<ServerBoard>('/api/library/drafts/' + id);
  if (gen !== generation) return;
  draftsChanged();
  if (
    drafts !== board.drafts ||
    notes !== board.notes ||
    style !== board.style ||
    stackId !== board.stackId ||
    newStackName !== board.newStackName
  )
    throw new Error('The copy is in Drafts. Save your newer edits too.');
  generation++;
  reset(false);
  batchId = id;
  apply(server);
}

const problem = (err: unknown) => ({
  text: err instanceof Error ? err.message : 'That did not work. Try again.',
  tone: 'error' as const,
});

const publishKeys = new Map<string, string>();
export async function addDraftCards(target: Destination, ids: string[], reviewed: Draft[]): Promise<string> {
  const gen = generation;
  await saveBoard();
  if (gen !== generation || board.conflict || edits.size || Object.keys(choices).length)
    throw new Error('Wait for your edits to save.');
  // Saving the destination can bring in unseen images, even on drafts about to be left out.
  const changed = reviewed.some((old, i) => {
    const d = board.drafts[i];
    return !d || old.id !== d.id || old.rev !== d.rev || old.hintOn !== d.hintOn ||
      old.off !== d.off || old.later !== d.later || old.frontImageId !== d.frontImageId || old.backImageId !== d.backImageId;
  });
  if (changed || reviewed.length !== board.drafts.length)
    throw new Error('The batch changed. Check it, then add the cards again.');
  const items = ids.map((id) => ({ id, revision: board.drafts.find((d) => d.id === id)?.revision }));
  const excluded = board.drafts.filter((d) => d.off).map(({ id, revision }) => ({ id, revision }));
  const payload = { ...target, items, excluded, revision: board.revision };
  const key = JSON.stringify({ batchId, payload });
  const requestId = publishKeys.get(key) ?? crypto.randomUUID();
  publishKeys.set(key, requestId);
  const path = '/api/library/drafts/' + encodeURIComponent(batchId) + '/add';
  const result = await inOrder(() =>
    apiFetch<{ stackId: string; revision: number }>(path, {
      method: 'POST',
      body: JSON.stringify({ ...payload, requestId }),
    }),
  ).catch(async (err: unknown) => {
    if (!(err instanceof ApiError) || err.status !== 409 || gen !== generation) throw err;
    // Something changed, for example an assistant added images. Show it before the user adds the cards.
    const revision = board.revision;
    await refreshBoard().catch(() => {});
    throw board.revision === revision ? err : new Error('The batch changed. Check it, then add the cards again.');
  });
  publishKeys.delete(key);
  if (gen === generation) {
    const drafts = board.drafts.filter((d) => !ids.includes(d.id));
    if (drafts.every((d) => d.off)) resetBatch();
    else set({ ...board, revision: result.revision, stackId: result.stackId, newStackName: null, drafts, note: null });
    draftsChanged();
  }
  return result.stackId;
}

function reset(loaded: boolean) {
  recovery = undefined;
  if (saveTimer) clearTimeout(saveTimer);
  choices = {};
  originalTarget = undefined;
  edits.clear();
  set({ ...EMPTY, loaded });
}

/** After sign-out, another user may sign in: forget this user's board. */
export function forgetBoard(): void {
  generation += 1;
  batchId = 'main';
  publishKeys.clear();
  reset(false);
}
