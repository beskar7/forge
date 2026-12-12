import { DOCUMENT, EnvironmentInjector, runInInjectionContext } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { reloadStaleTab } from './stale-tab';

const GONE = new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js');

async function fail(o: { error?: unknown; navigated?: boolean; answer?: () => Promise<Response> }) {
  const assign = vi.fn();
  TestBed.configureTestingModule({
    providers: [
      { provide: Router, useValue: { navigated: o.navigated ?? true } },
      { provide: DOCUMENT, useValue: { location: { assign }, querySelectorAll: () => [] } },
    ],
  });
  await runInInjectionContext(TestBed.inject(EnvironmentInjector), () =>
    reloadStaleTab(
      { error: o.error ?? GONE, url: '/pools?q=a' },
      o.answer ?? (async () => new Response('', { status: 200 })),
    ),
  );
  return assign.mock.calls;
}

describe('reloadStaleTab', () => {
  it.each([
    GONE,
    new TypeError('error loading dynamically imported module: https://x/chunk-A.js'),
    new TypeError('Importing a module script failed.'),
  ])('opens the page from the server: %s', async (error) => {
    expect(await fail({ error })).toEqual([['/pools?q=a']]);
  });

  it('leaves other errors alone', async () => {
    expect(await fail({ error: new Error('boom') })).toEqual([]);
  });

  it('does not load the first page again and again', async () => {
    expect(await fail({ navigated: false })).toEqual([]);
  });

  it('keeps the tab while the server is away', async () => {
    expect(await fail({ answer: () => Promise.reject(new TypeError('offline')) })).toEqual([]);
    TestBed.resetTestingModule();
    expect(await fail({ answer: async () => new Response('', { status: 503 }) })).toEqual([]);
  });
});
