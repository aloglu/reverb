import type { CardType, RatingValue, UserPreferences } from '@reverb/shared';

export interface PublicUser {
  id: string;
  displayName: string;
  role: 'admin' | 'member';
  preferences: UserPreferences;
  aiAccessMode: 'shared' | 'byok' | 'off';
  /** True when the admin lets this user draft with the shared server key. */
  aiSharedAllowed: boolean;
  monthlyBudgetCents: number;
  monthlyTokenCap: number;
  createdAt: number;
}

export interface AuthStatus {
  initialized: boolean;
  user: PublicUser | null;
}

export interface PasskeyItem {
  id: string;
  deviceLabel: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface AdminUserItem {
  id: string;
  displayName: string;
  role: 'admin' | 'member';
  aiAccessMode: 'shared' | 'byok' | 'off';
  aiSharedAllowed: boolean;
  monthlyBudgetCents: number;
  monthlyTokenCap: number;
  cardCount: number;
  stackCount: number;
  lastReviewAt: number | null;
  monthlyUsedCents: number;
  createdAt: number;
}

/** What the home screen says about today. */
export interface TodaySummary {
  /** Scheduled answers given today. */
  reviewed: number;
  /** The usual time for one answer, or null if there are too few answers to tell. */
  msPerCard: number | null;
  /** When the next learned card comes due, or null. */
  nextDueAt: number | null;
  /** Cards are due, but today's limits stop them. */
  limitReached: boolean;
}

export interface StackSummary {
  id: string;
  slug: string;
  name: string;
  tabColor: string;
  totalCards: number;
  dueCount: number;
  /** Cards in review with an interval of 21 days or more. */
  matureCount: number;
  /** The time of the last answer in this stack, or null. */
  lastReviewAt: number | null;
  createdAt: number;
  /** What the AI model must always do for this stack. */
  aiInstructions: string;
  study: StackStudyOptions;
}

/** A stack's study options. Limits: null = not set (the level below applies). */
export interface StackStudyOptions {
  presetId: string;
  newLimit: number | null;
  reviewLimit: number | null;
  newLimitToday: number | null;
  reviewLimitToday: number | null;
  /** The limits that apply today. */
  effective: { newPerDay: number; reviewsPerDay: number };
}

/** Study options shared by stacks: each stack uses one preset. */
export interface StudyPreset {
  id: string;
  name: string;
  isDefault: boolean;
  newPerDay: number;
  reviewsPerDay: number;
  desiredRetention: number;
  maximumIntervalDays: number;
  stackCount: number;
}

export interface CardItem {
  id: string;
  stackId: string;
  cardType: CardType;
  front: string;
  back: string;
  hint: string;
  frontImageId: string | null;
  backImageId: string | null;
  suspended: boolean;
  due: number;
  dueLabel: string;
  isDue: boolean;
  /** Forgotten 8 or more times. */
  isLeech: boolean;
  createdAt: number;
}

export interface StudyCardItem {
  id: string;
  stackId: string;
  stackName: string;
  cardType: CardType;
  front: string;
  back: string;
  hint: string;
  frontImageId: string | null;
  backImageId: string | null;
  intervals: Record<RatingValue, string>;
}

/** A request that failed. `status` is 0 when no answer came: no connection, or the server is off. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
      ...init,
    });
  } catch {
    throw new ApiError('Could not reach the server. Check your connection.', 0);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`;
    throw new ApiError(msg, res.status);
  }
  return data as T;
}

export async function uploadMediaFile(file: File): Promise<{ id: string; url: string }> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/media', {
    method: 'POST',
    credentials: 'same-origin',
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof data?.error === 'string' ? data.error : `Upload failed (${res.status})`;
    throw new Error(msg);
  }
  return data as { id: string; url: string };
}

export function extractPastedImage(e: React.ClipboardEvent): File | null {
  const items = e.clipboardData?.items;
  if (!items) return null;
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      return item.getAsFile();
    }
  }
  return null;
}

export type FileExportResult = 'shared' | 'downloaded' | 'cancelled' | 'gesture-expired';

async function saveDownloadedBlob(blob: Blob, filename: string, mime: string): Promise<FileExportResult> {
  const isTouchMobile =
    window.matchMedia?.('(pointer: coarse)').matches || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

  if (isTouchMobile && typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
    const file = new File([blob], filename, { type: mime });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return 'cancelled';
        }
        if (err instanceof DOMException && err.name === 'NotAllowedError') {
          return 'gesture-expired';
        }
        throw err;
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'downloaded';
}

export async function exportStackFile(
  stackId: string,
  format: 'json' | 'csv',
): Promise<FileExportResult> {
  const res = await fetch(`/api/transfer/stacks/${encodeURIComponent(stackId)}/export?format=${format}`, {
    credentials: 'same-origin',
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const msg = typeof data?.error === 'string' ? data.error : `Export failed (${res.status})`;
    throw new Error(msg);
  }

  const disposition = res.headers.get('content-disposition') ?? '';
  const match = disposition.match(/filename="([^"]+)"/i);
  const filename = match?.[1] || `stack.${format}`;
  const blob = await res.blob();
  const mime = blob.type || (format === 'json' ? 'application/json' : 'text/csv');
  return saveDownloadedBlob(blob, filename, mime);
}

export async function downloadBackupFile(name: string): Promise<FileExportResult> {
  const res = await fetch(`/api/backups/${encodeURIComponent(name)}`, {
    credentials: 'same-origin',
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const msg = typeof data?.error === 'string' ? data.error : `Backup download failed (${res.status})`;
    throw new Error(msg);
  }
  const blob = await res.blob();
  return saveDownloadedBlob(blob, name, blob.type || 'application/zip');
}
