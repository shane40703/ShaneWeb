import type { PushMessage, PushReceipt } from '@/lib/push-messages';

/** What one receipt report counted. `alreadyRead`: this browser had read it, before or now. */
export interface PushReceiptResult {
  delivered: boolean;
  read: boolean;
  alreadyRead: boolean;
}

/**
 * How announcements reach the page and receipts leave it: the seam between <PushMessages>
 * and the backend, so its tests can drive it with a fake.
 */
export interface PushTransport {
  /**
   * Hands every answer to `next` until unsubscribed. `fromCache`: an answer the server has not
   * confirmed yet (only the old realtime listener had those). `error` gets the failure with
   * its Firestore-style code and ends the subscription; the page decides when to subscribe
   * again.
   */
  subscribe: (
    test: boolean,
    next: (messages: PushMessage[], fromCache?: boolean) => void,
    error: (reason?: unknown) => void,
  ) => () => void;
  record: (receipt: PushReceipt, browserId: string) => Promise<PushReceiptResult>;
}
