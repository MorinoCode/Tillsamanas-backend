import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { config } from '../config';

export type UploadKind = 'avatar' | 'event' | 'home';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const SAFE_FILENAME_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/i;

const DIMENSIONS: Record<UploadKind, { width: number; height: number; fit: 'cover' | 'inside' }> = {
  avatar: { width: 512, height: 512, fit: 'cover' },
  event: { width: 1600, height: 900, fit: 'inside' },
  home: { width: 1600, height: 1600, fit: 'inside' },
};

/** Inspect raw file header bytes instead of trusting Content-Type. */
export function detectImageMime(buffer: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF .... WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function getUploadRootDir(): string {
  return path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
}

export function isValidUploadKind(value: unknown): value is UploadKind {
  return value === 'avatar' || value === 'event' || value === 'home';
}

export function isValidUploadFilename(filename: string): boolean {
  return SAFE_FILENAME_PATTERN.test(filename);
}

/**
 * Normalizes orientation, strips all EXIF/GPS/ICC metadata, resizes within
 * bounds, and encodes to WebP.
 */
export async function processImageToWebp(
  input: Buffer,
  kind: UploadKind
): Promise<{ buffer: Buffer; width: number; height: number }> {
  if (input.length === 0) {
    throw new Error('Empty image payload.');
  }
  if (input.length > MAX_UPLOAD_BYTES) {
    throw new Error('Image exceeds the 5 MB limit.');
  }
  if (!detectImageMime(input)) {
    throw new Error('Unsupported image format. Only JPEG, PNG, and WebP are allowed.');
  }

  const target = DIMENSIONS[kind];
  // `.rotate()` applies EXIF orientation before sharp drops all metadata by default.
  const { data, info } = await sharp(input, { failOn: 'error', limitInputPixels: 40_000_000 })
    .rotate()
    .resize({
      width: target.width,
      height: target.height,
      fit: target.fit,
      withoutEnlargement: true,
    })
    .webp({ quality: 82 })
    .toBuffer({ resolveWithObject: true });

  return { buffer: data, width: info.width, height: info.height };
}

export async function saveUploadedImage(
  input: Buffer,
  kind: UploadKind
): Promise<{
  filename: string;
  relativePath: string;
  url: string;
  width: number;
  height: number;
  sizeBytes: number;
}> {
  const processed = await processImageToWebp(input, kind);
  const filename = `${randomUUID()}.webp`;
  const dir = path.join(getUploadRootDir(), kind);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, filename), processed.buffer);

  const relativePath = `/uploads/${kind}/${filename}`;
  let origin: string;
  try {
    origin = new URL(config.publicApiUrl).origin;
  } catch {
    origin = config.publicApiUrl.replace(/\/api\/v1\/?$/, '').replace(/\/$/, '');
  }
  return {
    filename,
    relativePath,
    url: `${origin}${relativePath}`,
    width: processed.width,
    height: processed.height,
    sizeBytes: processed.buffer.length,
  };
}

const LOCAL_UPLOAD_PATH_PATTERN =
  /\/uploads\/(avatar|event)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp)$/i;

/**
 * Deletes a locally stored uploaded avatar/event image if `url` points to one.
 * Used during GDPR account erasure so deleted members' photos do not linger.
 */
export async function deleteLocalUploadByUrl(url: string | null | undefined): Promise<void> {
  if (!url) return;
  const match = LOCAL_UPLOAD_PATH_PATTERN.exec(url.trim());
  if (!match) return;
  const [, kind, filename] = match;
  const filePath = path.join(getUploadRootDir(), kind, filename);
  try {
    await fs.unlink(filePath);
  } catch {
    // Missing or already-deleted file is safe to ignore.
  }
}
