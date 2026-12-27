import type { ScreenName } from '../components/TopBar';

export interface ParsedRoute {
  screen: ScreenName;
  stackSlug: string | null;
  batchId?: string;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseRoute(pathname: string, search: string): ParsedRoute {
  const clean = pathname.replace(/\/+$/, '') || '/';

  if (clean === '/' || clean === '/stacks') {
    return { screen: 'box', stackSlug: null };
  }

  const editMatch = clean.match(/^\/stacks\/([^/]+)\/edit$/);
  if (editMatch) {
    return { screen: 'index', stackSlug: safeDecode(editMatch[1]) };
  }

  if (clean === '/study') {
    return { screen: 'study', stackSlug: null };
  }

  const studyMatch = clean.match(/^\/study\/([^/]+)$/);
  if (studyMatch) {
    return { screen: 'study', stackSlug: safeDecode(studyMatch[1]) };
  }

  if (clean === '/drafts') return { screen: 'drafts', stackSlug: null };
  const batch = clean.match(/^\/drafts\/([a-zA-Z0-9_-]{1,100})$/);
  if (batch) return { screen: 'batch', stackSlug: null, batchId: batch[1] };

  if (clean === '/stats') {
    return { screen: 'stats', stackSlug: null };
  }

  if (clean === '/create') {
    const params = new URLSearchParams(search);
    const stackSlug = params.get('stack')?.trim() || null;
    return { screen: 'create', stackSlug };
  }

  if (clean === '/settings') {
    return { screen: 'settings', stackSlug: null };
  }

  if (clean === '/help') {
    return { screen: 'help', stackSlug: null };
  }

  return { screen: 'box', stackSlug: null };
}

export function buildRoutePath(screen: ScreenName, stackSlug?: string | null): string {
  switch (screen) {
    case 'box':
      return '/';
    case 'study':
      return stackSlug ? `/study/${encodeURIComponent(stackSlug)}` : '/study';
    case 'index':
      return stackSlug ? `/stacks/${encodeURIComponent(stackSlug)}/edit` : '/';
    case 'drafts':
      return '/drafts';
    case 'batch':
      return stackSlug ? '/drafts/' + encodeURIComponent(stackSlug) : '/drafts';
    case 'stats':
      return '/stats';
    case 'create':
      return stackSlug ? `/create?stack=${encodeURIComponent(stackSlug)}` : '/create';
    case 'settings':
      return '/settings';
    case 'help':
      return '/help';
  }
}
