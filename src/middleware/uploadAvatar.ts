import multer from 'multer';
import type { Request, Response, NextFunction } from 'express';
import { validationError } from '../lib/httpErrors';
import { assertUploadContent, IMAGE_UPLOAD_TYPES } from '../helpers/uploadContent.helper';

const maxBytes = Number(process.env.AVATAR_MAX_UPLOAD_BYTES) || 2 * 1024 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

const singleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: maxBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('INVALID_AVATAR_MIME'));
    }
  },
}).single('file');

async function verifyAvatar(file: Express.Multer.File | undefined): Promise<void> {
  if (!file?.buffer?.length) return;
  await assertUploadContent(
    file,
    IMAGE_UPLOAD_TYPES,
    'Avatar content is not a valid JPEG, PNG or WebP image'
  );
}

/**
 * Wraps multer so upload failures become our standard `VALIDATION_ERROR`
 * responses instead of raw `MulterError`s. Keeps the file in memory only
 * (`multer.memoryStorage`) so nothing is written to the container disk, and
 * sniffs/decodes the bytes so the declared MIME is not trusted.
 */
export function uploadAvatar(req: Request, res: Response, next: NextFunction): void {
  singleUpload(req, res, (err: unknown) => {
    if (!err) {
      verifyAvatar(req.file).then(() => next(), next);
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        next(validationError(`Avatar exceeds the maximum size of ${maxBytes} bytes`));
        return;
      }
      next(validationError(`Upload error: ${err.message}`));
      return;
    }
    if (err instanceof Error && err.message === 'INVALID_AVATAR_MIME') {
      next(validationError('Avatar must be a JPEG, PNG or WebP image'));
      return;
    }
    next(err);
  });
}
