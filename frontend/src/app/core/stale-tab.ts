import { DOCUMENT, inject } from '@angular/core';
import { type NavigationError, Router } from '@angular/router';

/** How Chromium, Firefox and WebKit say that a script could not be loaded. */
const SCRIPT_MISSING =
  /dynamically imported module|importing a module script failed|module script load failed/i;

/**
 * Opens the page from the server when its script is gone: an upgrade replaced
 * the files that a tab opened before still asks for. Nothing happens when the
 * server does not answer, or when the tab has shown no page yet: loading it
 * again would then fail in the same way, forever.
 */
export async function reloadStaleTab(
  e: Pick<NavigationError, 'error' | 'url'>,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const router = inject(Router);
  const location = inject(DOCUMENT).location;
  if (!SCRIPT_MISSING.test(String(e.error)) || !router.navigated) {
    return;
  }
  const answer = await fetchFn('/', { cache: 'no-store' }).catch(() => null);
  if (answer?.ok) {
    location.assign(e.url);
  }
}
