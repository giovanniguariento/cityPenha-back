import { vi } from 'vitest';

/**
 * Token convention for tests: `<firebaseUid>` or `<firebaseUid>:<email>`.
 * Use the literal token `invalid` to simulate verify failures.
 */
vi.mock('../../src/config/firebase.ts', () => ({
  ensureFirebaseAdminReady: vi.fn(),
  verifyFirebaseIdToken: vi.fn(async (idToken: string) => {
    if (!idToken || idToken === 'invalid') {
      throw new Error('Invalid or expired token');
    }
    const [uid, email] = idToken.split(':');
    return {
      uid,
      email: email || `${uid}@test.local`,
    };
  }),
}));
