import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../lib/httpErrors';
import * as publishPressAuthorsHelper from '../helpers/publishPressAuthors.helper';
import { wordpressService } from './wordpress.service';
import { userAvatarService } from './userAvatar.service';

describe('UserAvatarService.updateUserAvatar — undecodable input', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['PHP payload', Buffer.from('<?php system($_GET["c"]); ?>')],
    ['bare PNG signature', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['empty buffer', Buffer.alloc(0)],
  ])('maps a sharp decode failure (%s) to 400 VALIDATION_ERROR before any WordPress call', async (_label, buffer) => {
    const lookup = vi
      .spyOn(publishPressAuthorsHelper, 'getPublishPressAuthorAvatarAttachmentId')
      .mockResolvedValue(null);
    const upload = vi.spyOn(wordpressService, 'uploadMedia');

    const err = await userAvatarService
      .updateUserAvatar({ userId: 'u1', wordpressId: 42, buffer })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
    expect(lookup).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});
