import { useRef, useState } from 'react';

interface ImportNotes {
  imageOcclusion: number;
  noFront: number;
  unknownNoteType: number;
  sounds: number;
  extraImages: number;
  formatting: number;
  buried: number;
  flagged: number;
  shortened: number;
  typeInAnswer: number;
  invalidFsrsParams: number;
}

export interface AnkiImportReport {
  stacks: { id: string; name: string; slug: string; cards: number; created: boolean }[];
  cards: number;
  reviews: number;
  duplicates: number;
  presets: { name: string; created: boolean; customFsrs: boolean }[];
  images: { imported: number; missing: number; unsupported: number };
  notes: ImportNotes;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** What the import changed or could not keep, in plain sentences. */
export function describeReport(r: AnkiImportReport): { done: string[]; changed: string[] } {
  const done: string[] = [];
  const newStacks = r.stacks.filter((s) => s.created).length;
  if (r.cards > 0) {
    done.push(
      `Imported ${plural(r.cards, 'card')} into ${plural(r.stacks.length, 'stack')}` +
        (newStacks < r.stacks.length ? ` (${newStacks} new)` : '') +
        (r.reviews > 0 ? `, with ${plural(r.reviews, 'past review')}.` : '.'),
    );
  } else {
    done.push('No new cards were imported.');
  }
  if (r.duplicates > 0) done.push(`Skipped ${plural(r.duplicates, 'card')} that an earlier import already brought in.`);
  for (const p of r.presets.filter((p) => p.created)) {
    done.push(`Added the preset “${p.name}”${p.customFsrs ? ' with its FSRS settings from Anki' : ''}.`);
  }
  if (r.images.imported > 0) done.push(`Imported ${plural(r.images.imported, 'image')}.`);

  const n = r.notes;
  const changed: string[] = [];
  if (n.imageOcclusion) changed.push(`${plural(n.imageOcclusion, 'Image Occlusion card')} skipped. reverb cannot show them.`);
  if (n.noFront) changed.push(`${plural(n.noFront, 'card')} with an empty front skipped.`);
  if (n.unknownNoteType) changed.push(`${plural(n.unknownNoteType, 'card')} with a damaged note type skipped.`);
  if (n.formatting) changed.push(`${plural(n.formatting, 'card')} lost formatting such as bold or colors. The text is kept.`);
  if (n.sounds) changed.push(`${plural(n.sounds, 'card')} had sounds. reverb cannot play them, so they were removed.`);
  if (n.extraImages) changed.push(`${plural(n.extraImages, 'card')} had more than one image on a side. Only the first is kept.`);
  if (r.images.missing) changed.push(`${plural(r.images.missing, 'image')} not found in the package.`);
  if (r.images.unsupported) changed.push(`${plural(r.images.unsupported, 'image')} not imported: only PNG, JPEG, WebP and GIF up to 5 MB.`);
  if (n.typeInAnswer) changed.push(`${plural(n.typeInAnswer, 'card')} used “type in the answer”. To type answers, choose Typed Recall on the study screen.`);
  if (n.shortened) changed.push(`${plural(n.shortened, 'card')} had text longer than 4,000 characters. The text was shortened.`);
  if (n.buried) changed.push(`${plural(n.buried, 'buried card')} can be studied now.`);
  if (n.flagged) changed.push(`${plural(n.flagged, 'card')} lost a flag. reverb has no flags.`);
  if (n.invalidFsrsParams) changed.push(`${plural(n.invalidFsrsParams, 'preset')} had FSRS settings that reverb cannot use. They use the default settings.`);
  return { done, changed };
}

/** Upload with progress (fetch cannot report upload progress). */
function uploadPackage(file: File, onProgress: (fraction: number) => void): Promise<AnkiImportReport> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/import/anki');
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.upload.onload = () => onProgress(1);
    xhr.onload = () => {
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data as AnkiImportReport);
      else if (xhr.status === 413 && !(data as { error?: string } | null)?.error) {
        reject(new Error('The file is too large for the server or for the proxy in front of it.'));
      } else {
        const msg = (data as { error?: string } | null)?.error;
        reject(new Error(typeof msg === 'string' ? msg : `The import failed (${xhr.status}).`));
      }
    };
    xhr.onerror = () => reject(new Error('The upload stopped. Check the connection and try again.'));
    xhr.send(file);
  });
}

export function AnkiImportRow({ onImported, onToast }: { onImported: () => Promise<void>; onToast: (msg: string) => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [report, setReport] = useState<AnkiImportReport | null>(null);

  async function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setReport(null);
    setProgress(0);
    try {
      const result = await uploadPackage(file, setProgress);
      setReport(result);
      await onImported();
      onToast(result.cards > 0 ? `Imported ${plural(result.cards, 'card')}` : 'No new cards to import');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'The import failed');
    } finally {
      setProgress(null);
    }
  }

  const busy = progress !== null;
  const text = report ? describeReport(report) : null;

  return (
    <div className="px-4 py-3 border-b" style={{ borderColor: 'var(--line)' }}>
      <div className="flex items-center justify-between gap-4">
        <div className="text-sm font-semibold">Import Anki Package</div>
        <input
          ref={inputRef}
          type="file"
          accept=".apkg,.colpkg"
          className="hidden"
          aria-label="Anki package file"
          onChange={handleFile}
        />
        <button type="button" className="t-btn" disabled={busy} onClick={() => inputRef.current?.click()}>
          {!busy ? 'Choose .apkg' : progress < 1 ? `Uploading ${Math.round(progress * 100)}%` : 'Importing…'}
        </button>
      </div>
      {text && (
        <div className="mt-3 text-sm flex flex-col gap-2" role="status">
          <ul className="flex flex-col gap-1">
            {text.done.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {text.changed.length > 0 && (
            <>
              <div className="text-xs font-semibold pt-1" style={{ color: 'var(--ink-2)' }}>
                What changed
              </div>
              <ul className="flex flex-col gap-1" style={{ color: 'var(--ink-2)' }}>
                {text.changed.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          )}
          <div className="flex justify-end">
            <button type="button" className="t-btn" onClick={() => setReport(null)}>
              Close Report
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
