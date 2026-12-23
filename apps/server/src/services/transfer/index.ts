import { z } from 'zod';
import { cardTypeOf, cardTypeSchema, type CardType } from '@reverb/shared';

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
      .map((c) => ({
        front: c.front.trim().slice(0, 4000),
        back: c.back.trim().slice(0, 4000),
        hint: c.hint.trim().slice(0, 500),
        cardType: cardTypeOf(c.front),
        suspended: c.suspended,
      }));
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
    } else if (ch === '"') {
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
    const dataRows = hasHeader ? rows.slice(1) : rows;
    // Only a file that reverb made has these columns. A file from elsewhere keeps its apostrophes.
    const cell = hasHeader && first.includes('cardtype') ? unguardCsvCell : (v: string) => v;
    const pausedCol = hasHeader ? first.indexOf('paused') : -1;

    const result: TransferCard[] = [];
    for (const cols of dataRows) {
      const front = cell(cols[0] ?? '').trim().slice(0, 4000);
      if (!front) continue;
      const back = cell(cols[1] ?? '').trim().slice(0, 4000);
      const hint = cell(cols[2] ?? '').trim().slice(0, 500);
      const suspended = pausedCol >= 0 && (cols[pausedCol] ?? '').trim().toLowerCase() === 'yes';
      const cardType: CardType = cardTypeOf(front);

      result.push({ front, back, hint, cardType, suspended });
    }
    return { cards: result, skipped: dataRows.length - result.length };
  },
};

export function getTransferAdapter(format: string): TransferAdapter | null {
  if (format === 'json') return jsonTransferAdapter;
  if (format === 'csv') return csvTransferAdapter;
  return null;
}
