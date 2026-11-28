import { cloudRouter } from '@/server/cloud/router.server';

/**
 * Batched sync uploads can pass Next's default 1 MB; Vercel itself stops at about 4.5 MB. A
 * request stuck on a struggling Firestore ends after 30 s instead of running for minutes; the
 * browser gives up after 20 s anyway.
 */
export const config = { api: { bodyParser: { sizeLimit: '2mb' } }, maxDuration: 30 };

/** Every /api/cloud/* call, in one function; the routes live in src/server/cloud. */
export default cloudRouter;
