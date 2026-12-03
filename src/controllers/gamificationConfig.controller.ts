import type { Request, Response } from 'express';
import {
  getXpPerComment,
  getXpPerExperienceComment,
  getXpPerRead,
} from '../config/gamificationXp';
import { setFeedCacheHeaders } from '../helpers/feedCache.helper';
import { sendJsonSuccess } from '../lib/apiResponse';

/**
 * Public, read-only XP rules so the frontend never hardcodes reward promises.
 * No auth and no DB — values come from env/constants only.
 */
export class GamificationConfigController {
  public getRules = async (_req: Request, res: Response): Promise<void> => {
    setFeedCacheHeaders(res, false);
    sendJsonSuccess(res, {
      xpPerRead: getXpPerRead(),
      xpPerComment: getXpPerComment(),
      xpPerExperienceComment: getXpPerExperienceComment(),
    });
  };
}
