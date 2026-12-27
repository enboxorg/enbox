import type { ActivatePolyfillsOptions, CacheCheckCallback, CacheCheckResult, DrlFetchEvent } from '@enbox/browser';

import { activatePolyfills, clearDrlCache, deactivatePolyfills } from '@enbox/browser';

// A page application must not need the conflicting WebWorker ambient library.
// @ts-expect-error FetchEvent is intentionally unavailable in this DOM-only project
declare const nativeWorkerEvent: FetchEvent;
void nativeWorkerEvent;

const onCacheCheck: CacheCheckCallback = (event, drl) => {
  const url: string = drl;
  void url;
  if ('request' in event) {
    const request: Request = event.request;
    const client: string = event.clientId;
    void request;
    void client;
  }
  return { ttl: 30_000 };
};
const options: ActivatePolyfillsOptions = { onCacheCheck };
activatePolyfills(options);
deactivatePolyfills();
const cleared: Promise<boolean> = clearDrlCache();
void cleared;

declare const event: DrlFetchEvent;
const decision: CacheCheckResult | undefined | null | Promise<CacheCheckResult | undefined | null> =
  onCacheCheck(event, 'drl:test');
const preload: Promise<Response | undefined> = event.preloadResponse;
void decision;
void preload;
