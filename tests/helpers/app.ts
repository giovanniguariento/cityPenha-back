import type { Application } from 'express';
import app from '../../src/app';

/** Express app without listen — for Supertest. */
export function getTestApp(): Application {
  return app;
}
