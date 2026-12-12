import { DOCUMENT, Injectable, inject, signal } from '@angular/core';
import { type NavigationError, Router } from '@angular/router';

/** How Chromium, Firefox and WebKit say that a script could not be loaded. */
const SCRIPT_MISSING =
  /dynamically imported module|importing a module script failed|module script load failed/i;

/**
 * Helps a tab whose scripts are gone, because an upgrade replaced the files
 * that it still asks for: opens the page from the server instead.
 */
@Injectable({ providedIn: 'root' })
export class StaleTab {
  private readonly router = inject(Router);
  private readonly location = inject(DOCUMENT).location;

  /**
   * The page this tab should have shown first, when its script is missing.
   * Loading it again would fail in the same way, forever, so the app says so
   * instead. The address bar no longer has it: the router takes it back.
   */
  readonly failed = signal<string | null>(null);

  async recover(
    e: Pick<NavigationError, 'error' | 'url'>,
    fetchFn: typeof fetch = fetch,
  ): Promise<void> {
    if (!SCRIPT_MISSING.test(String(e.error))) {
      return;
    }
    if (!this.router.navigated) {
      this.failed.set(samePage(e.url));
      return;
    }
    const answer = await fetchFn('/', { cache: 'no-store' }).catch(() => null);
    if (answer?.ok) {
      this.location.assign(samePage(e.url));
    }
  }

  loadAgain(): void {
    this.location.assign(this.failed() ?? '/');
  }
}

/**
 * The router's URL as a path of this site. It may begin with two slashes, as
 * for the link "/(//evil.example", which a browser takes for another site.
 */
function samePage(url: string): string {
  return '/' + url.replace(/^[/\\\s]+/, '');
}
