import { useRef, useState } from 'react';
import { uploadMediaFile } from '../lib/api';
import { playClick } from '../lib/sound';

interface ImageSlotProps {
  imageId: string | null;
  label?: string;
  compact?: boolean;
  onChange: (imageId: string | null) => void;
  onError: (msg: string) => void;
}

export function ImageSlot({ imageId, label = 'Add image', compact = false, onChange, onError }: ImageSlotProps) {
  const [uploading, setUploading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    try {
      const uploaded = await uploadMediaFile(file);
      playClick(460);
      onChange(uploaded.id);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Could not upload image');
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  }

  return (
    <div className="flex items-center gap-2">
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => handleFile(e.target.files?.[0])}
      />

      {imageId ? (
        <div className="flex items-center gap-2">
          <img
            src={`/api/media/${encodeURIComponent(imageId)}`}
            alt=""
            className={compact ? 'h-10 w-10 rounded-lg object-cover' : 'h-14 w-14 rounded-xl object-cover'}
            style={{ border: '1px solid var(--line-strong)', background: 'var(--well)' }}
          />
          <button
            type="button"
            className="t-btn"
            style={{ height: 26, fontSize: 11.5, padding: '0 8px' }}
            onClick={() => {
              playClick(280);
              onChange(null);
            }}
          >
            Remove
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="text-xs font-semibold border-0 bg-transparent cursor-pointer inline-flex items-center gap-1"
          style={{ color: 'var(--ink-2)' }}
          disabled={uploading}
          onClick={() => inputRef.current?.click()}
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="3" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <path d="m21 15-5-5L5 21" />
          </svg>
          <span>{uploading ? 'Uploading…' : label}</span>
        </button>
      )}
    </div>
  );
}
