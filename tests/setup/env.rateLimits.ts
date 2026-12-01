/**
 * Isolated env for rate-limit smoke tests.
 * Must NOT raise WRITE/VIEW limits (unlike tests/setup/env.ts).
 */
import { config } from 'dotenv';
import { resolve } from 'node:path';

config({ path: resolve(process.cwd(), '.env'), quiet: true });

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.TZ = 'America/Sao_Paulo';

process.env.DATABASE_NAME = process.env.TEST_DATABASE_NAME || 'citypenha_test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  `mysql://${process.env.DATABASE_USER}:${process.env.DATABASE_PASSWORD}@${process.env.DATABASE_HOST}:${process.env.DATABASE_PORT}/${process.env.DATABASE_NAME}`;

process.env.ADMIN_FIREBASE_UIDS = process.env.TEST_ADMIN_FIREBASE_UIDS || 'firebase-admin-1';
process.env.XP_PER_READ = process.env.XP_PER_READ || '10';

// Tight limits so the 3rd request in a window yields 429.
process.env.VIEW_RATE_LIMIT_PER_IP = '2';
process.env.VIEW_RATE_LIMIT_WINDOW_MS = '60000';
process.env.WRITE_RATE_LIMIT_MAX = '2';
process.env.WRITE_RATE_LIMIT_WINDOW_MS = '60000';
// Per-IP limiters under test in rate-limits.test.ts: the 3rd request of an IP inside the window yields 429.
process.env.SIGNUP_RATE_LIMIT_MAX = '2';
process.env.SIGNUP_RATE_LIMIT_WINDOW_MS = '3600000';
process.env.OG_IMAGE_RATE_LIMIT_MAX = '2';
process.env.OG_IMAGE_RATE_LIMIT_WINDOW_MS = '60000';

if (!process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY) {
  process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
}

if (!process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({
    type: 'service_account',
    project_id: 'citypenha-test',
    private_key_id: 'test',
    private_key:
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKtest\n-----END RSA PRIVATE KEY-----\n',
    client_email: 'test@citypenha-test.iam.gserviceaccount.com',
    client_id: '0',
  });
}
