import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectImageMime,
  isValidUploadFilename,
  processImageToWebp,
  saveUploadedImage,
} from '../../src/services/imageUpload';

describe('imageUpload service', () => {
  let tempDir: string | null = null;
  const originalUploadDir = process.env.UPLOAD_DIR;

  afterEach(async () => {
    process.env.UPLOAD_DIR = originalUploadDir;
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('detects JPEG, PNG, and WebP magic bytes and rejects non-images', () => {
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(
      'image/jpeg'
    );
    expect(
      detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
    ).toBe('image/png');
    expect(detectImageMime(Buffer.from('RIFF1234WEBP'))).toBe('image/webp');
    expect(detectImageMime(Buffer.from('<svg>bad</svg>'))).toBeNull();
  });

  it('validates strict UUID .webp filenames', () => {
    expect(isValidUploadFilename('123e4567-e89b-12d3-a456-426614174000.webp')).toBe(true);
    expect(isValidUploadFilename('../etc/passwd')).toBe(false);
    expect(isValidUploadFilename('avatar.png')).toBe(false);
  });

  it('converts a JPEG with EXIF metadata to stripped WebP and saves to disk', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tillsamanas-upload-'));
    process.env.UPLOAD_DIR = tempDir;

    const jpegWithExif = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 120, b: 60 } },
    })
      .withMetadata({ exif: { IFD0: { Artist: 'Private Camera' } } })
      .jpeg()
      .toBuffer();

    const processed = await processImageToWebp(jpegWithExif, 'avatar');
    const meta = await sharp(processed.buffer).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.exif).toBeUndefined();
    expect(processed.width).toBeLessThanOrEqual(512);
    expect(processed.height).toBeLessThanOrEqual(512);

    const saved = await saveUploadedImage(jpegWithExif, 'event');
    expect(saved.relativePath).toMatch(/^\/uploads\/event\/[0-9a-f-]+\.webp$/);
    const stat = await fs.stat(path.join(tempDir, 'event', saved.filename));
    expect(stat.size).toBe(saved.sizeBytes);
  });
});
