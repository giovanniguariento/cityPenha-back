import type { User } from '../generated/prisma/client';
import type { VerifiedUploadType } from '../helpers/uploadContent.helper';

declare global {
  namespace Express {
    interface Request {
      /** Set by Firebase token middleware after verifying the ID token. */
      firebaseAuth?: { uid: string; email?: string };
      /** App user row when the Firebase user is registered in our DB. */
      appUser?: User;
    }
    namespace Multer {
      interface File {
        /** Real content type, set by the upload middlewares after sniffing the bytes. */
        verifiedUpload?: VerifiedUploadType;
      }
    }
  }
}

export {};
