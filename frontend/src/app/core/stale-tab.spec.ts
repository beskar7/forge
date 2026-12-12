import { DOCUMENT } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { StaleTab } from './stale-tab';

const GONE = new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js');

async function fail(
  o: {
    error?: unknown;
    url?: string;
    navigated?: boolean;
    answer?: () => Promise<Response>;
  } = {},
) {
  TestBed.resetTestingModule();
  const assign = vi.fn();
  TestBed.configureTestingModule({
    providers: [
      { provide: Router, useValue: { navigated: o.navigated ?? true } },
      { provide: DOCUMENT, useValue: { location: { assign }, querySelectorAll: () => [] } },
    ],
  });
  const tab = TestBed.inject(StaleTab);
  await tab.recover(
    { error: o.error ?? GONE, url: o.url ?? '/pools?q=a' },
    o.answer ?? (async () => new Response('', { status: 200 })),
  );
  return { opened: assign.mock.calls.flat(), failed: tab.failed() };
}

const NOTHING = { opened: [], failed: false };

describe('StaleTab', () => {
  it.each([
    GONE,
    new TypeError('error loading dynamically imported module: https://x/chunk-A.js'),
    new TypeError('Importing a module script failed.'),
  ])('opens the page from the server: %s', async (error) => {
    expect(await fail({ error })).toEqual({ opened: ['/pools?q=a'], failed: false });
  });

  it('leaves other errors alone', async () => {
    expect(await fail({ error: new Error('boom') })).toEqual(NOTHING);
  });

  it('says so, instead of loading the first page again and again', async () => {
    expect(await fail({ navigated: false })).toEqual({ opened: [], failed: true });
    expect(await fail({ navigated: false, error: new Error('boom') })).toEqual(NOTHING);
  });

  it('keeps the tab while the server is away', async () => {
    expect(await fail({ answer: () => Promise.reject(new TypeError('offline')) })).toEqual(NOTHING);
    expect(await fail({ answer: async () => new Response('', { status: 503 }) })).toEqual(NOTHING);
  });

  // The router makes "//evil.example" out of the link "/(//evil.example".
  it.each([
    '//evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    'https://evil.example',
  ])('never leaves this site: %s', async (url) => {
    const { opened } = await fail({ url });
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0], 'https://forge.example/x').origin).toBe('https://forge.example');
  });
});
