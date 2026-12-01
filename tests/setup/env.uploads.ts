/**
 * Isolated env for upload-limit / MIME / limiter-ordering tests (H9).
 *
 * The upload middlewares and their rate limiters read these variables once, at module load,
 * so they must not share a process with the default suite (env.ts leaves them at production
 * defaults: 100 MiB video, 5 per hour avatar uploads, ...).
 */
import './env';

// Large enough that the fixed 5 MiB thumbnail / article-image ceilings (which are enforced *after*
// Multer buffered the part) stay reachable, yet small enough to allocate in a test.
process.env.SHORT_VIDEO_MAX_BYTES = String(6 * 1024 * 1024);
process.env.ARTICLE_MEDIA_MAX_BYTES = String(6 * 1024 * 1024);
// Tiny ceilings for the middlewares whose limit is fully env-driven.
process.env.EXPERIENCE_COVER_MAX_BYTES = '1024';
process.env.AVATAR_MAX_UPLOAD_BYTES = '1024';

// Tight limiter windows: the 4th request of a user inside the window yields 429.
process.env.SHORT_POST_RATE_LIMIT = '3';
process.env.ARTICLE_MEDIA_UPLOAD_RATE_LIMIT = '3';
process.env.AVATAR_UPLOAD_RATE_LIMIT = '3';
process.env.WRITE_RATE_LIMIT_MAX = '3';
process.env.WRITE_RATE_LIMIT_WINDOW_MS = '60000';
