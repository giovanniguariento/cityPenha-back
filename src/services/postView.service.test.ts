import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashVisitorKey, postViewService } from './postView.service';

describe('hashVisitorKey', () => {
  let originalSalt: string | undefined;

  beforeEach(() => {
    originalSalt = process.env.VIEW_VISITOR_SALT;
  });

  afterEach(() => {
    if (originalSalt === undefined) delete process.env.VIEW_VISITOR_SALT;
    else process.env.VIEW_VISITOR_SALT = originalSalt;
  });

  it('is deterministic for the same visitor id + salt', () => {
    process.env.VIEW_VISITOR_SALT = 'test-salt';
    const a = hashVisitorKey('550e8400-e29b-41d4-a716-446655440000');
    const b = hashVisitorKey('550e8400-e29b-41d4-a716-446655440000');
    expect(a).toBe(b);
    expect(a).toHaveLength(64);
  });

  it('changes when salt changes', () => {
    process.env.VIEW_VISITOR_SALT = 'salt-a';
    const a = hashVisitorKey('550e8400-e29b-41d4-a716-446655440000');
    process.env.VIEW_VISITOR_SALT = 'salt-b';
    const b = hashVisitorKey('550e8400-e29b-41d4-a716-446655440000');
    expect(a).not.toBe(b);
  });
});

describe('PostViewService.recordAnonymousView validation', () => {
  it('rejects non UUID v4 visitorId', async () => {
    await expect(postViewService.recordAnonymousView(1, 'not-a-uuid')).rejects.toMatchObject({
      statusCode: 400,
      code: 'BAD_REQUEST',
    });
  });
});
