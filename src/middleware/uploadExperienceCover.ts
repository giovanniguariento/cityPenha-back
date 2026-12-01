import multer from 'multer';
import type { Request, Response, NextFunction } from 'express';
import { validationError } from '../lib/httpErrors';
import { assertUploadContent, IMAGE_UPLOAD_TYPES } from '../helpers/uploadContent.helper';
import { shortThumbnailMaxBytes } from './uploadShortVideo';

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

const coverMaxBytes =
  Number(process.env.EXPERIENCE_COVER_MAX_BYTES) || shortThumbnailMaxBytes;

const singleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: coverMaxBytes, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_MIME.has(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(new Error('INVALID_EXPERIENCE_COVER_MIME'));
  },
}).single('cover');

async function verifyCover(file: Express.Multer.File | undefined): Promise<void> {
  if (!file?.buffer?.length) return;
  await assertUploadContent(
    file,
    IMAGE_UPLOAD_TYPES,
    'Cover content is not a valid JPEG, PNG or WebP image'
  );
}

/**
 * Multipart cover image for experience create/update (`cover` field). The bytes are
 * sniffed/decoded; the declared MIME is not trusted.
 */
export function uploadExperienceCover(req: Request, res: Response, next: NextFunction): void {
  singleUpload(req, res, (err: unknown) => {
    if (!err) {
      verifyCover(req.file).then(() => next(), next);
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        next(validationError(`Cover exceeds the maximum size of ${coverMaxBytes} bytes`));
        return;
      }
      next(validationError(`Upload error: ${err.message}`));
      return;
    }
    if (err instanceof Error && err.message === 'INVALID_EXPERIENCE_COVER_MIME') {
      next(validationError('Cover must be JPEG, PNG or WebP'));
      return;
    }
    next(err);
  });
}
