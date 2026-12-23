import { useSyncExternalStore } from 'react';
import type { DraftStyle } from '@reverb/shared';
import { apiFetch, ApiError } from './api';

/**
 * The AI Assist board: the notes, the drafts, and what the AI model does now. The server
 * keeps it and does the work, so it is all there after the page was left or closed. This is
 * the copy that the screens show. It is shared by them, and it outlives them.
 */
export interface Draft {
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
  /** Goes up when the AI model (or Undo) wrote new words in this draft: its row shows them again. */
  rev: number;
}

export type DraftTask = 'draft' | 'change' | 'redo';

export interface BoardChoices {
  notes: string;
  style: DraftStyle;
  stackId: string | null;
  /** The name of a stack that is not made yet. */
  newStackName: string | null;
}

export interface Board extends BoardChoices {
  /** What the AI model does now, or null. */
  task: DraftTask | null;
  /** The draft that is being redone. */
  taskDraftId: string | null;
  note: { text: string; tone: 'info' | 'error' } | null;
  canUndo: boolean;
  drafts: Draft[];
  /** False until the server has answered once. */
  loaded: boolean;
}

type ServerBoard = Omit<Board, 'loaded' | 'drafts'> & { drafts: Omit<Draft, 'rev'>[] };
type DraftPatch = Partial<Omit<Draft, 'id' | 'rev'>>;

const EMPTY: Board = {
  notes: '', style: 'mixed', stackId: null, newStackName: null, task: null, taskDraftId: null, note: null, canUndo: false, drafts: [], loaded: false,
};
const POLL_MS = 1000;
/** Typing is saved after a short rest. */
const SAVE_MS = 500;

let board: Board = EMPTY;
/** A new user, or signed out: answers for the old one are dropped. */
let generation = 0;
const listeners = new Set<() => void>();
const endListeners = new Set<(board: Board) => void>();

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

/** Called each time the AI model is done. */
export function onDraftsDone(listener: (board: Board) => void): () => void {
  endListeners.add(listener);
  return () => void endListeners.delete(listener);
}

// ---------- What the user changed and the server does not have yet ----------
let choices: Partial<BoardChoices> = {};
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

let starting: DraftTask | null = null;

/** Take the server's board, under what is not saved yet. */
function apply(server: ServerBoard) {
  const before = new Map(board.drafts.map((d) => [d.id, d]));
  const drafts = server.drafts.map((d) => {
    const next = { ...d, ...edits.get(d.id) };
    const old = before.get(d.id);
    if (!old) return { ...next, rev: 0 };
    const same = old.front === next.front && old.back === next.back && old.hint === next.hint;
    return { ...next, rev: same ? old.rev : old.rev + 1 };
  });
  const ended = board.task !== null && server.task === null && !starting;
  set({ ...server, ...choices, ...(starting ? { task: starting, taskDraftId: board.taskDraftId, note: null, canUndo: false } : {}), drafts, loaded: true });
  if (ended) endListeners.forEach((l) => l(board));
  pollSoon();
}

// ---------- Watching a run ----------
let watchers = 0;
/** The board is on screen: nobody has to be told that the drafts are ready. */
export function watchBoard(): () => void {
  watchers += 1;
  return () => void (watchers -= 1);
}
export const boardOnScreen = () => watchers > 0;

let pollTimer: ReturnType<typeof setTimeout> | null = null;
function pollSoon() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  // Not on a hidden page: it looks again when it is back on screen.
  if (board.task && !starting && document.visibilityState !== 'hidden') pollTimer = setTimeout(() => void loadBoard(), POLL_MS);
}

/** Ask the server for the board. Without a connection, the copy here stays. */
export function loadBoard(): Promise<void> {
  const gen = generation;
  return inOrder(async () => {
    const server = await apiFetch<ServerBoard>('/api/ai/drafts');
    if (gen === generation) apply(server);
  }).catch(() => {
    if (gen === generation) pollSoon();
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void saveBoard(true);
    else if (board.task) void loadBoard();
  });
  window.addEventListener('online', () => {
    void saveBoard();
    if (board.task) void loadBoard();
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
  if (Object.keys(choices).length === 0 && edits.size === 0) return Promise.resolve();
  const gen = generation;
  return inOrder(async () => {
    const send = async (url: string, patch: object, done: (board?: ServerBoard) => void) => {
      const body = JSON.stringify(patch);
      let answer: { board?: ServerBoard } = {};
      try {
        // The browser takes at most 64 KB for a request that outlives its page.
        answer = await apiFetch<{ board?: ServerBoard }>(url, { method: 'PATCH', body, keepalive: leaving && body.length < 20_000 });
      } catch (err) {
        // No connection: it stays here and goes with the next save. Refused: it would be refused again.
        if (err instanceof ApiError && err.status === 0) return;
      }
      if (gen === generation) done(answer.board);
    };
    // The drafts first: a new stack is compared with their newest words.
    for (const [id, patch] of [...edits]) {
      await send(`/api/ai/drafts/${encodeURIComponent(id)}`, patch, () => {
        const left = Object.entries(edits.get(id) ?? {}).filter(([k, v]) => patch[k as keyof DraftPatch] !== v);
        if (left.length > 0) edits.set(id, Object.fromEntries(left));
        else edits.delete(id);
      });
    }
    const sent = choices;
    if (Object.keys(sent).length > 0) {
      await send('/api/ai/drafts', sent, (server) => {
        // Typed meanwhile: that is still unsaved.
        choices = Object.fromEntries(Object.entries(choices).filter(([k, v]) => sent[k as keyof BoardChoices] !== v));
        // Another stack: drafts that it has already are left out now.
        if (server) apply(server);
      });
    }
  });
}

/** The notes, the card type and the stack. */
export function editBoard(patch: Partial<BoardChoices>) {
  const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => board[k as keyof BoardChoices] !== v));
  if (Object.keys(changed).length === 0) return;
  choices = { ...choices, ...changed };
  set({ ...board, ...changed });
  saveSoon();
}

export function editDraft(id: string, patch: DraftPatch) {
  if (!board.drafts.some((d) => d.id === id)) return;
  edits.set(id, { ...edits.get(id), ...patch });
  set({ ...board, drafts: board.drafts.map((d) => (d.id === id ? { ...d, ...patch } : d)) });
  saveSoon();
}

// ---------- Actions ----------
const problem = (err: unknown) => ({ text: err instanceof Error ? err.message : 'That did not work. Try again.', tone: 'error' as const });

/** Start the AI model. The board says how it goes, also if it cannot start. */
export async function startDrafts(kind: DraftTask, now: BoardChoices, more: { request?: string; draftId?: string } = {}): Promise<boolean> {
  if (board.task) return false;
  const gen = generation;
  starting = kind;
  set({ ...board, ...now, task: kind, taskDraftId: more.draftId ?? null, note: null, canUndo: false });
  // The request has the newest notes and choices in it.
  choices = {};
  await saveBoard();
  try {
    await inOrder(async () => {
      const server = await apiFetch<ServerBoard>('/api/ai/drafts', { method: 'POST', body: JSON.stringify({ kind, ...now, ...more }) });
      if (gen !== generation) return;
      starting = null;
      apply(server);
      // A run can be over before the first look.
      if (!server.task) endListeners.forEach((l) => l(board));
    });
    return true;
  } catch (err) {
    if (gen !== generation) return false;
    starting = null;
    choices = { ...now, ...choices };
    set({ ...board, task: null, taskDraftId: null, note: problem(err) });
    saveSoon();
    // Another device started a run.
    if (err instanceof ApiError && err.status === 409) void loadBoard();
    return false;
  }
}

/** Stop the AI model. The cards that are ready stay. */
export async function stopDrafts(): Promise<void> {
  await inOrder(() => apiFetch('/api/ai/drafts/stop', { method: 'POST' })).catch(() => undefined);
  await loadBoard();
}

/** Put back the words from before the last change. `leave` lets the drafts that go play their exit. */
export async function undoDrafts(leave: (ids: string[]) => Promise<void>): Promise<void> {
  const gen = generation;
  await saveBoard();
  try {
    await inOrder(async () => {
      const server = await apiFetch<ServerBoard>('/api/ai/drafts/undo', { method: 'POST' });
      const stay = new Set(server.drafts.map((d) => d.id));
      await leave(board.drafts.filter((d) => !stay.has(d.id)).map((d) => d.id));
      if (gen === generation) apply(server);
    });
  } catch (err) {
    if (gen === generation) set({ ...board, note: problem(err) });
  }
}

/** Remove the notes and all drafts. Resolves to false if the server could not be reached. */
export async function clearDrafts(leave: () => Promise<void>): Promise<boolean> {
  const gen = generation;
  try {
    await inOrder(async () => {
      await apiFetch('/api/ai/drafts', { method: 'DELETE' });
      await leave();
      if (gen === generation) reset(true);
    });
    return true;
  } catch (err) {
    if (gen === generation) set({ ...board, note: problem(err) });
    return false;
  }
}

/** Save drafts as cards. They leave the board in the same request. */
export async function addDraftCards(body: object, ids: string[]): Promise<void> {
  const gen = generation;
  // The server must know which drafts were left out: only then can it tell when all is done.
  await saveBoard();
  await inOrder(() => apiFetch('/api/cards/bulk', { method: 'POST', body: JSON.stringify({ ...body, draftIds: ids }) }));
  if (gen !== generation) return;
  const added = new Set(ids);
  ids.forEach((id) => edits.delete(id));
  const drafts = board.drafts.filter((d) => !added.has(d.id));
  if (drafts.every((d) => d.off)) return reset(true);
  set({ ...board, drafts, note: null });
}

function reset(loaded: boolean) {
  if (saveTimer) clearTimeout(saveTimer);
  if (pollTimer) clearTimeout(pollTimer);
  saveTimer = pollTimer = null;
  choices = {};
  edits.clear();
  set({ ...EMPTY, loaded });
}

/** After sign-out, another user may sign in: forget this user's board. */
export function forgetBoard(): void {
  generation += 1;
  starting = null;
  reset(false);
}
