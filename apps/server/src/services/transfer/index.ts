import { z } from 'zod';
import { cardTypeSchema, hasClozeBlanks, type CardType } from '@reverb/shared';

export interface TransferCard {
  front: string;
  back: string;
  hint: string;
  cardType: CardType;
  tags: string[];
}

export interface TransferAdapter {
  format: 'json' | 'csv';
  mimeType: string;
  extension: string;
  serialize: (stackName: string, cards: TransferCard[]) => string;
  parse: (content: string) => TransferCard[];
}

const jsonPayloadSchema = z.object({
  version: z.number().optional(),
  stackName: z.string().optional(),
  cards: z.array(
    z.object({
      front: z.string().trim().min(1),
      back: z.string().optional().default(''),
      hint: z.string().optional().default(''),
      cardType: cardTypeSchema.optional(),
      tags: z.array(z.string()).optional().default([]),
    }),
  ),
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
    const parsed = Array.isArray(raw)
      ? jsonPayloadSchema.parse({ cards: raw })
      : jsonPayloadSchema.parse(raw);

    return parsed.cards.map((c) => ({
      front: c.front.trim().slice(0, 4000),
      back: c.back.trim().slice(0, 4000),
      hint: c.hint.trim().slice(0, 500),
      cardType: c.cardType ?? (hasClozeBlanks(c.front) ? 'cloze' : 'basic'),
      tags: c.tags
        .map((t) => t.trim().toLowerCase().slice(0, 40))
        .filter(Boolean)
        .slice(0, 20),
    }));
  },
};

function escapeCsvCell(value: string): string {
  // Neutralize spreadsheet formula injection (Excel/Calc)
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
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
    const header = 'front,back,hint,cardType,tags';
    const lines = cards.map((c) =>
      [
        escapeCsvCell(c.front),
        escapeCsvCell(c.back),
        escapeCsvCell(c.hint),
        escapeCsvCell(c.cardType),
        escapeCsvCell(c.tags.join(';')),
      ].join(','),
    );
    return [header, ...lines].join('\n');
  },
  parse(content) {
    const cleanContent = content.replace(/^\uFEFF/, '');
    const rows = parseCsvRows(cleanContent);
    if (rows.length === 0) return [];

    const first = rows[0].map((c) => c.trim().toLowerCase());
    const hasHeader = first[0] === 'front';
    const dataRows = hasHeader ? rows.slice(1) : rows;

    const result: TransferCard[] = [];
    for (const cols of dataRows) {
      const front = (cols[0] ?? '').trim().slice(0, 4000);
      if (!front) continue;
      const back = (cols[1] ?? '').trim().slice(0, 4000);
      const hint = (cols[2] ?? '').trim().slice(0, 500);
      const rawType = (cols[3] ?? '').trim().toLowerCase();
      const cardType: CardType =
        rawType === 'cloze' || hasClozeBlanks(front) ? 'cloze' : 'basic';
      const tags = (cols[4] ?? '')
        .split(/[;|]/)
        .map((t) => t.trim().toLowerCase().slice(0, 40))
        .filter(Boolean)
        .slice(0, 20);

      result.push({ front, back, hint, cardType, tags });
    }
    return result;
  },
};

export function getTransferAdapter(format: string): TransferAdapter | null {
  if (format === 'json') return jsonTransferAdapter;
  if (format === 'csv') return csvTransferAdapter;
  return null;
}
