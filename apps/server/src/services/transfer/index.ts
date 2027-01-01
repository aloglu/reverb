import { z } from 'zod';
import { cardTypeOf, type CardType } from '@reverb/shared';
import { cardTypeSchema } from '@reverb/shared/schemas';

export interface TransferCard {
  front: string;
  back: string;
  hint: string;
  cardType: CardType;
  /** Paused cards stay paused. */
  suspended: boolean;
}

export interface ParsedTransfer {
  cards: TransferCard[];
  /** Rows without front text, such as cards that had only an image. Images are not in these files. */
  skipped: number;
}

export interface TransferAdapter {
  format: 'json' | 'csv';
  mimeType: string;
  extension: string;
  serialize: (stackName: string, cards: TransferCard[]) => string;
  parse: (content: string) => ParsedTransfer;
}

/** The most cards one JSON or CSV file can import. */
export const MAX_IMPORT_CARDS = 5000;

export class TooManyCardsError extends Error {}
export class ImportFieldError extends Error {}

function importCard(front: string, back: string, hint: string, suspended: boolean): TransferCard {
  if (front.length > 4000 || back.length > 4000 || hint.length > 500) {
    throw new ImportFieldError('Use up to 4,000 characters per card side and 500 per hint.');
  }
  return { front, back, hint, cardType: cardTypeOf(front), suspended };
}

const jsonPayloadSchema = z.object({
  version: z.number().optional(),
  stackName: z.string().optional(),
  cards: z.array(
    z.object({
      front: z.string().optional().default(''),
      back: z.string().optional().default(''),
      hint: z.string().optional().default(''),
      suspended: z.boolean().optional().default(false),
      cardType: cardTypeSchema.optional(),
    }),
  ).max(MAX_IMPORT_CARDS),
});

export const jsonTransferAdapter: TransferAdapter = {
  format: 'json',
  mimeType: 'application/json; charset=utf-8',
  extension: 'json',
  serialize(stackName, cards) {
    return JSON.stringify(
      {
        version: 1,
        stackName,
        exportedAt: new Date().toISOString(),
        cards,
      },
      null,
      2,
    );
  },
  parse(content) {
    const raw = JSON.parse(content);
    // Count before validation: checking a very long list of wrong entries uses a lot of memory.
    const list = Array.isArray(raw) ? raw : (raw as { cards?: unknown } | null)?.cards;
    if (Array.isArray(list) && list.length > MAX_IMPORT_CARDS) throw new TooManyCardsError();
    const parsed = Array.isArray(raw)
      ? jsonPayloadSchema.parse({ cards: raw })
      : jsonPayloadSchema.parse(raw);

    const cards = parsed.cards
      .filter((c) => c.front.trim())
      .map((c) => importCard(c.front.trim(), c.back.trim(), c.hint.trim(), c.suspended));
    return { cards, skipped: parsed.cards.length - cards.length };
  },
};

/**
 * A spreadsheet runs a cell that starts with one of these as a formula. An
 * apostrophe in front stops that. Text that already has the apostrophe gets one
 * more, so the import can take exactly one away and give back the same text.
 */
const GUARDED = /^'*[=+\-@\t\r]/;
const unguardCsvCell = (value: string) => (value.startsWith("'") && GUARDED.test(value) ? value.slice(1) : value);

function escapeCsvCell(value: string): string {
  const safe = GUARDED.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function parseCsvRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && !cell.trim()) {
      // Spaces before the opening quote are not part of the field.
      cell = '';
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (inQuotes) throw new ImportFieldError('A quoted CSV field has no closing quote.');
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

export const csvTransferAdapter: TransferAdapter = {
  format: 'csv',
  mimeType: 'text/csv; charset=utf-8',
  extension: 'csv',
  serialize(_stackName, cards) {
    const header = 'front,back,hint,cardType,paused';
    const lines = cards.map((c) =>
      [
        escapeCsvCell(c.front),
        escapeCsvCell(c.back),
        escapeCsvCell(c.hint),
        escapeCsvCell(c.cardType),
        c.suspended ? 'yes' : 'no',
      ].join(','),
    );
    return [header, ...lines].join('\n');
  },
  parse(content) {
    const cleanContent = content.replace(/^\uFEFF/, '');
    const rows = parseCsvRows(cleanContent);
    if (rows.length === 0) return { cards: [], skipped: 0 };

    const first = rows[0].map((c) => c.trim().toLowerCase());
    const hasHeader = first[0] === 'front';
    // Keep positional files working, but don't treat a paused flag or card type as text.
    const column = (name: string, position: number) => {
      if (!hasHeader) return position;
      const named = first.indexOf(name);
      if (named >= 0) return named;
      return ['back', 'hint', 'paused', 'cardtype'].includes(first[position]) ? -1 : position;
    };
    const backCol = column('back', 1);
    const hintCol = column('hint', 2);
    const dataRows = hasHeader ? rows.slice(1) : rows;
    // Only a file that reverb made has these columns. A file from elsewhere keeps its apostrophes.
    const cell = hasHeader && first.includes('cardtype') ? unguardCsvCell : (v: string) => v;
    const pausedCol = hasHeader ? first.indexOf('paused') : -1;

    const result: TransferCard[] = [];
    for (const cols of dataRows) {
      const front = cell(cols[0] ?? '').trim();
      if (!front) continue;
      const back = cell(cols[backCol] ?? '').trim();
      const hint = cell(cols[hintCol] ?? '').trim();
      const suspended = pausedCol >= 0 && (cols[pausedCol] ?? '').trim().toLowerCase() === 'yes';
      result.push(importCard(front, back, hint, suspended));
      if (result.length > MAX_IMPORT_CARDS) throw new TooManyCardsError();
    }
    return { cards: result, skipped: dataRows.length - result.length };
  },
};

export function getTransferAdapter(format: string): TransferAdapter | null {
  if (format === 'json') return jsonTransferAdapter;
  if (format === 'csv') return csvTransferAdapter;
  return null;
}
