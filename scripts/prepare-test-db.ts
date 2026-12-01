/**
 * Creates `citypenha_test` (or TEST_DATABASE_NAME) and applies Prisma migrations.
 * Usage: npm run test:prepare
 */
import { config } from 'dotenv';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import mariadb from 'mariadb';

config({ path: resolve(process.cwd(), '.env') });

const host = process.env.DATABASE_HOST || '127.0.0.1';
const port = Number(process.env.DATABASE_PORT || 3306);
const user = process.env.DATABASE_USER;
const password = process.env.DATABASE_PASSWORD;
const dbName = process.env.TEST_DATABASE_NAME || 'citypenha_test';

if (!user || !password) {
  console.error('DATABASE_USER / DATABASE_PASSWORD required');
  process.exit(1);
}

const conn = await mariadb.createConnection({ host, port, user, password });
await conn.query(
  `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
);
await conn.end();

const databaseUrl = `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${dbName}`;
const result = spawnSync(
  'npx',
  ['prisma', 'migrate', 'deploy'],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      DATABASE_NAME: dbName,
    },
  }
);

process.exit(result.status ?? 1);
