import { isNativeApp } from './nativeBridge';

/** A photo ready to send: raw base64 JPEG for `analyzeParkingSign()`. */
export type PreparedPhoto =
  | { ok: true; imageData: string }
  | { ok: false; reason: 'unsupported-image' | 'too-large' | 'prep-failed' };

/** analyzeSign rejects anything longer. */
export const MAX_IMAGE_BASE64_CHARS = 5_500_000;
/** Longest edge and JPEG quality, tried in order until the photo is small enough. */
const SIZES = [{ edge: 2048, quality: 0.85 }, { edge: 1600, quality: 0.7 }];

/**
 * Sign scanning needs a camera in hand. A desktop browser would open a file picker instead, and
 * choosing existing files is deliberately not offered.
 */
export function canPhotographSigns(): boolean {
  if (isNativeApp()) return true;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(any-pointer: coarse)').matches;
}

async function decode(file: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Shrinks the camera photo on this phone and redraws it upright. Redrawing also leaves out
 * everything the camera stored beside the picture, including where it was taken.
 */
export async function prepareSignPhoto(file: Blob): Promise<PreparedPhoto> {
  let image: HTMLImageElement;
  try {
    image = await decode(file);
  } catch {
    return { ok: false, reason: 'unsupported-image' };
  }
  try {
    if (!image.naturalWidth || !image.naturalHeight) return { ok: false, reason: 'unsupported-image' };
    for (const { edge, quality } of SIZES) {
      const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) return { ok: false, reason: 'prep-failed' };
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const [header, imageData] = canvas.toDataURL('image/jpeg', quality).split(',');
      // A canvas the phone could not allocate yields "data:,".
      if (header !== 'data:image/jpeg;base64' || !imageData) return { ok: false, reason: 'prep-failed' };
      if (imageData.length <= MAX_IMAGE_BASE64_CHARS) return { ok: true, imageData };
    }
    return { ok: false, reason: 'too-large' };
  } catch {
    return { ok: false, reason: 'prep-failed' };
  }
}
