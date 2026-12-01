import { config } from 'dotenv';
import { resolve } from 'node:path';

config({ path: resolve(process.cwd(), '.env'), quiet: true });

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.TZ = 'America/Sao_Paulo';

// Isolate app tables from the local WordPress/dev schema.
process.env.DATABASE_NAME = process.env.TEST_DATABASE_NAME || 'citypenha_test';
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ||
  `mysql://${process.env.DATABASE_USER}:${process.env.DATABASE_PASSWORD}@${process.env.DATABASE_HOST}:${process.env.DATABASE_PORT}/${process.env.DATABASE_NAME}`;

process.env.ADMIN_FIREBASE_UIDS = process.env.TEST_ADMIN_FIREBASE_UIDS || 'firebase-admin-1';
process.env.WRITE_RATE_LIMIT_MAX = '10000';
process.env.SIGNUP_RATE_LIMIT_MAX = '10000';
process.env.VIEW_RATE_LIMIT_PER_IP = '10000';
process.env.XP_PER_READ = process.env.XP_PER_READ || '10';

// Fixed 32-byte key (64 hex chars) for credential crypto unit + integration tests.
if (!process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY) {
  process.env.WORDPRESS_CREDENTIALS_ENCRYPTION_KEY =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
}

// Prevent accidental Firebase Admin boot during imports (module is mocked in mockFirebase.ts).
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
