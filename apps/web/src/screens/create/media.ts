import { uploadMediaFile } from '../../lib/api';

export const mediaUrl = (id: string) => `/api/media/${encodeURIComponent(id)}`;

/** Opens the file chooser for one image. Resolves with null if the user cancels. */
export function pickImageFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/webp,image/gif';
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

/**
 * Uploads an image and waits until the browser can draw it, so the picture
 * never shows empty and then pops in late. Resolves with the media id.
 */
export async function uploadImage(file: File): Promise<string> {
  const { id } = await uploadMediaFile(file);
  const img = new Image();
  img.src = mediaUrl(id);
  await img.decode().catch(() => undefined);
  return id;
}
