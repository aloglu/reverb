import type { CardType, RatingValue, UserPreferences } from '@reverb/shared';

export interface PublicUser {
  id: string;
  displayName: string;
  role: 'admin' | 'member';
  preferences: UserPreferences;
  aiAccessMode: 'shared' | 'byok' | 'off';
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
  monthlyBudgetCents: number;
  monthlyTokenCap: number;
  createdAt: number;
}

export interface StackSummary {
  id: string;
  name: string;
  tabColor: string;
  totalCards: number;
  dueCount: number;
  ticks: number;
  createdAt: number;
}

export interface CardItem {
  id: string;
  stackId: string;
  cardType: CardType;
  front: string;
  back: string;
  hint: string;
  suspended: boolean;
  due: number;
  dueLabel: string;
  isDue: boolean;
  tags: string[];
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
  intervals: Record<RatingValue, string>;
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}
