import { TestBed } from '@angular/core/testing';

import { LogoutError, SessionService } from './session.service';

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
}

describe('SessionService', () => {
  let s: SessionService;
  beforeEach(() => {
    // Specs share a worker: start from empty storage so the checks below
    // see only what this service writes.
    localStorage.clear();
    sessionStorage.clear();
    s = TestBed.inject(SessionService);
  });

  it('loads an authenticated session and keeps the CSRF token in memory', async () => {
    await s.load(
      fakeFetch(200, {
        authenticated: true,
        mode: 'oidc',
        username: 'alice',
        groups: ['ops'],
        csrfToken: 't',
      }),
    );
    expect(s.state()).toBe('authenticated');
    expect(s.user()?.displayName).toBe('alice');
    expect(s.csrfToken()).toBe('t');
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('treats 401 as anonymous', async () => {
    await s.load(fakeFetch(401, { authenticated: false, mode: 'oidc' }));
    expect(s.state()).toBe('anonymous');
    expect(s.csrfToken()).toBeNull();
  });

  it('treats server errors and network failures as unreachable', async () => {
    await s.load(fakeFetch(502, {}));
    expect(s.state()).toBe('unreachable');
    await s.load((async () => {
      throw new TypeError('network');
    }) as typeof fetch);
    expect(s.state()).toBe('unreachable');
  });

  it('marks an authenticated session expired and drops credentials', async () => {
    await s.load(fakeFetch(200, { authenticated: true, username: 'alice', csrfToken: 't' }));
    s.markExpired();
    expect(s.state()).toBe('expired');
    expect(s.user()).toBeNull();
    expect(s.csrfToken()).toBeNull();
  });

  it('only builds same-app login redirects', () => {
    expect(s.loginUrl('/hosts?x=1')).toBe('/auth/login?redirect=%2Fhosts%3Fx%3D1');
    expect(s.loginUrl('https://evil.example')).toBe('/auth/login?redirect=%2F');
  });

  it('sends the CSRF header on logout and clears the session', async () => {
    await s.load(fakeFetch(200, { authenticated: true, username: 'alice', csrfToken: 't' }));
    let header: string | null = null;
    const end = await s.logout((async (_u: RequestInfo | URL, init?: RequestInit) => {
      header = new Headers(init?.headers).get('X-Forge-CSRF');
      return new Response(JSON.stringify({ endSessionUrl: 'https://idp.example/logout' }), {
        status: 200,
      });
    }) as typeof fetch);
    expect(header).toBe('t');
    expect(end).toBe('https://idp.example/logout');
    expect(s.state()).toBe('anonymous');
  });

  it('keeps the session when the gateway refuses the sign-out', async () => {
    await s.load(fakeFetch(200, { authenticated: true, username: 'alice', csrfToken: 't' }));
    await expect(s.logout(fakeFetch(403, {}))).rejects.toThrow(/still signed in/);
    expect(s.state()).toBe('authenticated');
    expect(s.csrfToken()).toBe('t');
  });

  it('keeps the session when the gateway is unreachable during sign-out', async () => {
    await s.load(fakeFetch(200, { authenticated: true, username: 'alice', csrfToken: 't' }));
    await expect(
      s.logout((async () => {
        throw new TypeError('network');
      }) as typeof fetch),
    ).rejects.toBeInstanceOf(LogoutError);
    expect(s.state()).toBe('authenticated');
  });

  it('treats 401 on sign-out as already signed out', async () => {
    await s.load(fakeFetch(200, { authenticated: true, username: 'alice', csrfToken: 't' }));
    expect(await s.logout(fakeFetch(401, {}))).toBeNull();
    expect(s.state()).toBe('anonymous');
  });
});
