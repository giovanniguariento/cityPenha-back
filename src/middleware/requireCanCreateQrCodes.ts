import type { Request, Response, NextFunction } from 'express';
import { forbidden } from '../lib/httpErrors';

/** Requires `req.appUser.canCreateQrCodes`. Does not require a WordPress account. */
export function requireCanCreateQrCodes(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  const user = req.appUser;
  if (!user?.canCreateQrCodes) {
    next(forbidden('User is not allowed to create QR codes'));
    return;
  }
  next();
}
