import api from './api';
import type { ScreenshotImportResult } from '../../shared/screenshotImport';

/** Longest side sent; more pixels cost more to read and don't help */
const MAX_SIDE = 1568;

/** Shrinks a screenshot to MAX_SIDE as a JPEG, keeping its shape */
async function shrink(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Choose a screenshot (an image file)');
  }
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error('That picture couldn’t be read. Try a PNG or JPG.');
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(new Error('Could not process that picture')),
      'image/jpeg',
      0.9
    );
  });
}

/** Sends a bet slip screenshot to be read and matched to live odds */
export default async function importScreenshot(
  file: File
): Promise<ScreenshotImportResult> {
  const image = await shrink(file);
  const { data } = await api.post<ScreenshotImportResult>(
    '/odds/screenshot',
    image,
    { headers: { 'Content-Type': 'image/jpeg' }, timeout: 60_000 }
  );
  return data;
}
