import { Request, Response } from 'express';
import fs from 'fs/promises';
import path from 'path';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { isHostEligible, loadHost } from '../events/events.shared';
import {
  MAX_UPLOAD_BYTES,
  detectImageMime,
  getUploadRootDir,
  isValidUploadFilename,
  isValidUploadKind,
  saveUploadedImage,
  type UploadKind,
} from '../../services/imageUpload';

/** Validates a raw image body, stores it as WebP and answers with its URL. */
export async function storeUploadedImage(req: Request, res: Response, kind: UploadKind) {
  const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (buffer.length === 0) {
    return res.status(400).json({
      success: false,
      code: 'EMPTY_UPLOAD',
      message: 'Image body is required.',
    });
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    return res.status(413).json({
      success: false,
      code: 'UPLOAD_TOO_LARGE',
      message: 'Image must be 5 MB or smaller.',
    });
  }
  if (!detectImageMime(buffer)) {
    return res.status(400).json({
      success: false,
      code: 'UNSUPPORTED_IMAGE_TYPE',
      message: 'Only JPEG, PNG, and WebP images are supported.',
    });
  }

  try {
    const saved = await saveUploadedImage(buffer, kind);
    return res.status(201).json({
      success: true,
      data: {
        url: saved.url,
        path: saved.relativePath,
        width: saved.width,
        height: saved.height,
        sizeBytes: saved.sizeBytes,
        format: 'webp',
      },
    });
  } catch {
    return res.status(400).json({
      success: false,
      code: 'INVALID_IMAGE',
      message: 'Could not process the uploaded image.',
    });
  }
}

export const UploadsController = {
  /** POST /api/v1/uploads/image?kind=avatar|event */
  async uploadImage(req: AuthenticatedRequest, res: Response) {
    const rawKind = typeof req.query.kind === 'string' ? req.query.kind : 'event';
    // `home` is written only by the admin panel, never by a member.
    if (!isValidUploadKind(rawKind) || rawKind === 'home') {
      return res.status(400).json({
        success: false,
        code: 'INVALID_UPLOAD_KIND',
        message: 'Upload kind must be avatar or event.',
      });
    }

    // Event cover uploads are restricted to accounts eligible to host events,
    // preventing freshly-created unverified accounts from filling server disk.
    if (rawKind === 'event' && req.user?.id) {
      const host = await loadHost(req.user.id);
      if (!isHostEligible(host)) {
        return res.status(403).json({
          success: false,
          code: 'HOST_REQUIRED',
          message: 'Verify your account before uploading event images.',
        });
      }
    }

    return storeUploadedImage(req, res, rawKind);
  },

  /** GET /uploads/:kind/:filename */
  async serveUploadedImage(req: Request, res: Response) {
    const { kind, filename } = req.params;
    if (!isValidUploadKind(kind) || !isValidUploadFilename(filename)) {
      return res.status(404).json({ success: false, message: 'Not found' });
    }
    const filePath = path.join(getUploadRootDir(), kind, filename);
    try {
      const data = await fs.readFile(filePath);
      res.set({
        'Content-Type': 'image/webp',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      return res.status(200).send(data);
    } catch {
      return res.status(404).json({ success: false, message: 'Not found' });
    }
  },
};
