import admin from 'firebase-admin';
import { logger } from '../lib/logger';

let initialized = false;

function resolveEmulatorProjectId(): string {
  if (process.env.FIREBASE_PROJECT_ID?.trim()) {
    return process.env.FIREBASE_PROJECT_ID.trim();
  }
  const json = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (json) {
    try {
      const parsed = JSON.parse(json) as { project_id?: string };
      if (parsed.project_id?.trim()) {
        return parsed.project_id.trim();
      }
    } catch {
      // fall through
    }
  }
  return 'citypenha';
}

function initFirebaseAdmin(): void {
  if (initialized) return;

  try {
    // Auth Emulator: no real service-account key required.
    if (process.env.FIREBASE_AUTH_EMULATOR_HOST) {
      admin.initializeApp({ projectId: resolveEmulatorProjectId() });
      initialized = true;
      return;
    }

    const json = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (json) {
      const cred = JSON.parse(json) as admin.ServiceAccount;
      admin.initializeApp({ credential: admin.credential.cert(cred) });
    } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      admin.initializeApp();
    } else {
      throw new Error(
        'Firebase Admin is not configured: set FIREBASE_SERVICE_ACCOUNT (JSON string) or GOOGLE_APPLICATION_CREDENTIALS'
      );
    }
    initialized = true;
  } catch (error) {
    logger.error({ err: error }, 'Firebase Admin initialization failed');
    // Fail hard — do not mark initialized so misconfig is visible and retries can succeed after fix
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/** Call once at process startup so misconfiguration aborts boot. */
export function ensureFirebaseAdminReady(): void {
  initFirebaseAdmin();
}

/** Verifies a Firebase ID token (e.g. from Authorization: Bearer). */
export async function verifyFirebaseIdToken(idToken: string): Promise<admin.auth.DecodedIdToken> {
  initFirebaseAdmin();
  return admin.auth().verifyIdToken(idToken);
}
