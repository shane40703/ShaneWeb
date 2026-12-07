import { cloudRouter } from '@/server/cloud/router.server';

/**
 * Batched sync uploads can pass Next's default 1 MB; Vercel itself stops at about 4.5 MB. A
 * request stuck on a struggling Firestore ends after 30 s instead of running for minutes. The
 * browser waits 20 s for a GET and 40 s for other methods. An accepted Firestore commit
 * can survive a lost response; the routes enforce version and deletion checks in Firestore.
 */
export const config = { api: { bodyParser: { sizeLimit: '2mb' } }, maxDuration: 30 };

/** Every /api/cloud/* call, in one function; the routes live in src/server/cloud. */
export default cloudRouter;
