import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { validationError } from '../lib/httpErrors';

export type UploadMimeType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/gif'
  | 'video/mp4'
  | 'video/quicktime'
  | 'video/webm';

export interface VerifiedUploadType {
  mimeType: UploadMimeType;
  extension: string;
  kind: 'image' | 'video';
}

const TYPES: Record<UploadMimeType, VerifiedUploadType> = {
  'image/jpeg': { mimeType: 'image/jpeg', extension: 'jpg', kind: 'image' },
  'image/png': { mimeType: 'image/png', extension: 'png', kind: 'image' },
  'image/webp': { mimeType: 'image/webp', extension: 'webp', kind: 'image' },
  'image/gif': { mimeType: 'image/gif', extension: 'gif', kind: 'image' },
  'video/mp4': { mimeType: 'video/mp4', extension: 'mp4', kind: 'video' },
  'video/quicktime': { mimeType: 'video/quicktime', extension: 'mov', kind: 'video' },
  'video/webm': { mimeType: 'video/webm', extension: 'webm', kind: 'video' },
};

/** `sharp().metadata().format` that must match the sniffed image MIME. */
const SHARP_FORMAT: Partial<Record<UploadMimeType, string>> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export const IMAGE_UPLOAD_TYPES: ReadonlySet<UploadMimeType> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const VIDEO_UPLOAD_TYPES: ReadonlySet<UploadMimeType> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
]);

export const MEDIA_UPLOAD_TYPES: ReadonlySet<UploadMimeType> = new Set([
  ...IMAGE_UPLOAD_TYPES,
  ...VIDEO_UPLOAD_TYPES,
]);

/**
 * ISO BMFF brands of video containers. Image formats that share the `ftyp` box
 * (HEIC/HEIF/AVIF: `heic`, `mif1`, `avif`, …) are deliberately absent.
 */
const VIDEO_FTYP_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso8', 'iso9',
  'mp41', 'mp42', 'mp71', 'avc1', 'M4V ', 'M4VH', 'M4VP', 'dash', 'mmp4', 'MSNV',
  '3gp4', '3gp5', '3gp6', '3g2a', 'qt  ',
]);

function startsWith(buffer: Buffer, signature: number[], offset = 0): boolean {
  if (buffer.length < offset + signature.length) return false;
  return signature.every((byte, i) => buffer[offset + i] === byte);
}

function ascii(buffer: Buffer, start: number, end: number): string {
  return buffer.subarray(start, end).toString('latin1');
}

function sniffIsoBmff(buffer: Buffer): VerifiedUploadType | null {
  if (buffer.length < 16 || ascii(buffer, 4, 8) !== 'ftyp') return null;
  const boxSize = buffer.readUInt32BE(0);
  if (boxSize < 16 || boxSize > buffer.length || boxSize % 4 !== 0) return null;

  const majorBrand = ascii(buffer, 8, 12);
  const brands = [majorBrand];
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    brands.push(ascii(buffer, offset, offset + 4));
  }
  if (!brands.some((brand) => VIDEO_FTYP_BRANDS.has(brand))) return null;
  return majorBrand === 'qt  ' ? TYPES['video/quicktime'] : TYPES['video/mp4'];
}

/** EBML header (`1A 45 DF A3`) whose DocType element (`42 82`) is `webm`. */
function sniffWebm(buffer: Buffer): VerifiedUploadType | null {
  if (!startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  const header = buffer.subarray(0, Math.min(buffer.length, 64));
  const docTypeAt = header.indexOf(Buffer.from([0x42, 0x82]));
  if (docTypeAt < 0 || docTypeAt + 3 > header.length) return null;
  const sizeByte = header[docTypeAt + 2];
  // Only 1-byte EBML vints (marker bit 0x80) are expected for a short DocType string.
  if ((sizeByte & 0x80) === 0) return null;
  const length = sizeByte & 0x7f;
  const start = docTypeAt + 3;
  if (start + length > header.length) return null;
  return ascii(header, start, start + length) === 'webm' ? TYPES['video/webm'] : null;
}

/** Identifies the real container from its leading bytes; never looks at client metadata. */
export function sniffUploadType(buffer: Buffer): VerifiedUploadType | null {
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return TYPES['image/jpeg'];
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return TYPES['image/png'];
  }
  if (ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 12) === 'WEBP') {
    return TYPES['image/webp'];
  }
  const gifHeader = ascii(buffer, 0, 6);
  if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return TYPES['image/gif'];
  return sniffIsoBmff(buffer) ?? sniffWebm(buffer);
}

async function decodesAs(buffer: Buffer, mimeType: UploadMimeType): Promise<boolean> {
  try {
    const meta = await sharp(buffer, { failOn: 'error' }).metadata();
    return meta.format === SHARP_FORMAT[mimeType] && !!meta.width && !!meta.height;
  } catch {
    return false;
  }
}

/**
 * Returns the verified type when `buffer` really is one of `allowed`, or `null`.
 * Images must also have a header Sharp can decode into a matching format with dimensions.
 */
export async function verifyUploadContent(
  buffer: Buffer,
  allowed: ReadonlySet<UploadMimeType>
): Promise<VerifiedUploadType | null> {
  const sniffed = sniffUploadType(buffer);
  if (!sniffed || !allowed.has(sniffed.mimeType)) return null;
  if (sniffed.kind === 'image' && !(await decodesAs(buffer, sniffed.mimeType))) return null;
  return sniffed;
}

/**
 * Verifies a Multer file in place: on success the verified type is stored on
 * `file.verifiedUpload`; otherwise throws `400 VALIDATION_ERROR` with `message`.
 */
export async function assertUploadContent(
  file: Express.Multer.File,
  allowed: ReadonlySet<UploadMimeType>,
  message: string
): Promise<VerifiedUploadType> {
  const verified = file.buffer?.length ? await verifyUploadContent(file.buffer, allowed) : null;
  if (!verified) throw validationError(message);
  file.verifiedUpload = verified;
  return verified;
}

/** Fails closed when a file reaches a controller without passing `assertUploadContent`. */
export function requireVerifiedUpload(file: Express.Multer.File): VerifiedUploadType {
  if (!file.verifiedUpload) throw validationError('Upload content was not verified');
  return file.verifiedUpload;
}

/**
 * Server-generated filename for WordPress: the client `originalname` is never used,
 * and the extension comes from the verified content type.
 */
export function buildSafeUploadFilename(prefix: string, verified: VerifiedUploadType): string {
  return `${prefix}-${randomUUID()}.${verified.extension}`;
}
