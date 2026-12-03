import type { Request, Response, NextFunction } from 'express';
import { forbidden } from '../lib/httpErrors';

/**
 * Allows experience creators or QR creators.
 * Used so QR-only creators can list experiences they already own for the picker.
 */
export function requireCanCreateExperiencesOrQrCodes(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  const user = req.appUser;
  if (user?.canCreateExperiences || user?.canCreateQrCodes) {
    next();
    return;
  }
  next(forbidden('User is not allowed to list owned experiences'));
}
