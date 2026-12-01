import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { HttpError } from '../lib/httpErrors';
import {
  IMAGE_UPLOAD_TYPES,
  MEDIA_UPLOAD_TYPES,
  VIDEO_UPLOAD_TYPES,
  assertUploadContent,
  buildSafeUploadFilename,
  requireVerifiedUpload,
  sniffUploadType,
  verifyUploadContent,
} from './uploadContent.helper';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const JPEG = await sharp(PNG).jpeg().toBuffer();
const WEBP = await sharp(PNG).webp().toBuffer();
const GIF = await sharp(PNG).gif().toBuffer();
const PHP = Buffer.from('<?php system($_GET["c"]); ?>');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>');

function ftyp(majorBrand: string, compatible: string[] = []): Buffer {
  const size = 16 + compatible.length * 4;
  const box = Buffer.alloc(size + 64);
  box.writeUInt32BE(size, 0);
  box.write('ftyp', 4, 'latin1');
  box.write(majorBrand, 8, 'latin1');
  compatible.forEach((brand, i) => box.write(brand, 16 + i * 4, 'latin1'));
  return box;
}

function ebml(docType: string): Buffer {
  const doc = Buffer.from(docType, 'latin1');
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]),
    Buffer.from([0x42, 0x82, 0x80 | doc.length]),
    doc,
    Buffer.alloc(32),
  ]);
}

function multerFile(buffer: Buffer): Express.Multer.File {
  return { buffer, size: buffer.length, mimetype: 'image/png', originalname: 'shell.php' } as Express.Multer.File;
}

describe('sniffUploadType', () => {
  it.each([
    ['JPEG', JPEG, 'image/jpeg', 'jpg'],
    ['PNG', PNG, 'image/png', 'png'],
    ['WebP', WEBP, 'image/webp', 'webp'],
    ['GIF', GIF, 'image/gif', 'gif'],
    ['MP4 (isom)', ftyp('isom', ['isom', 'mp41']), 'video/mp4', 'mp4'],
    ['MP4 (mp42)', ftyp('mp42'), 'video/mp4', 'mp4'],
    ['M4V', ftyp('M4V ', ['M4V ', 'mp42']), 'video/mp4', 'mp4'],
    ['QuickTime', ftyp('qt  ', ['qt  ']), 'video/quicktime', 'mov'],
    ['WebM', ebml('webm'), 'video/webm', 'webm'],
  ])('identifies %s from its leading bytes', (_label, buffer, mimeType, extension) => {
    expect(sniffUploadType(buffer)).toMatchObject({ mimeType, extension });
  });

  it.each([
    ['PHP', PHP],
    ['SVG', SVG],
    ['HTML', HTML],
    ['empty', Buffer.alloc(0)],
    ['HEIC (image brand in an ftyp box)', ftyp('heic', ['mif1', 'heic'])],
    ['AVIF', ftyp('avif', ['avif', 'mif1'])],
    ['ftyp box larger than the buffer', (() => { const b = ftyp('isom'); b.writeUInt32BE(9999, 0); return b; })()],
    ['Matroska (EBML, non-webm DocType)', ebml('matroska')],
    ['bare EBML magic', Buffer.from([0x1a, 0x45, 0xdf, 0xa3])],
  ])('rejects %s', (_label, buffer) => {
    expect(sniffUploadType(buffer)).toBeNull();
  });
});

describe('verifyUploadContent', () => {
  it('accepts real images on image routes and real videos on video routes', async () => {
    await expect(verifyUploadContent(PNG, IMAGE_UPLOAD_TYPES)).resolves.toMatchObject({ mimeType: 'image/png' });
    await expect(verifyUploadContent(JPEG, IMAGE_UPLOAD_TYPES)).resolves.toMatchObject({ mimeType: 'image/jpeg' });
    await expect(verifyUploadContent(WEBP, MEDIA_UPLOAD_TYPES)).resolves.toMatchObject({ mimeType: 'image/webp' });
    await expect(verifyUploadContent(ftyp('isom'), VIDEO_UPLOAD_TYPES)).resolves.toMatchObject({ mimeType: 'video/mp4' });
  });

  it('enforces the route allowlist on the *real* type', async () => {
    await expect(verifyUploadContent(PNG, VIDEO_UPLOAD_TYPES)).resolves.toBeNull();
    await expect(verifyUploadContent(ftyp('isom'), IMAGE_UPLOAD_TYPES)).resolves.toBeNull();
    await expect(verifyUploadContent(GIF, IMAGE_UPLOAD_TYPES)).resolves.toBeNull();
  });

  it('rejects an image signature whose header sharp cannot decode', async () => {
    const forged = Buffer.concat([PNG.subarray(0, 8), PHP]);
    expect(sniffUploadType(forged)?.mimeType).toBe('image/png');
    await expect(verifyUploadContent(forged, IMAGE_UPLOAD_TYPES)).resolves.toBeNull();
    await expect(verifyUploadContent(PNG.subarray(0, 40), IMAGE_UPLOAD_TYPES)).resolves.toBeNull();
  });

  it('rejects disguised non-media payloads', async () => {
    for (const payload of [PHP, SVG, HTML]) {
      await expect(verifyUploadContent(payload, MEDIA_UPLOAD_TYPES)).resolves.toBeNull();
    }
  });
});

describe('assertUploadContent / requireVerifiedUpload', () => {
  it('records the verified type on the file', async () => {
    const file = multerFile(JPEG);
    await assertUploadContent(file, IMAGE_UPLOAD_TYPES, 'bad');
    expect(file.verifiedUpload).toMatchObject({ mimeType: 'image/jpeg', extension: 'jpg' });
    expect(requireVerifiedUpload(file)).toBe(file.verifiedUpload);
  });

  it('throws 400 VALIDATION_ERROR with the caller message for disguised content', async () => {
    const file = multerFile(PHP);
    const err = await assertUploadContent(file, IMAGE_UPLOAD_TYPES, 'Cover is bad').catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR', message: 'Cover is bad' });
    expect(file.verifiedUpload).toBeUndefined();
  });

  it('requireVerifiedUpload fails closed for an unverified file', () => {
    expect(() => requireVerifiedUpload(multerFile(PNG))).toThrow(HttpError);
  });
});

describe('buildSafeUploadFilename', () => {
  it('uses a random UUID and the verified extension, never the client name', () => {
    const verified = sniffUploadType(PNG)!;
    const a = buildSafeUploadFilename('article-image', verified);
    const b = buildSafeUploadFilename('article-image', verified);
    expect(a).toMatch(/^article-image-[0-9a-f-]{36}\.png$/);
    expect(a).not.toBe(b);
  });
});
