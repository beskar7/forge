import { Injectable, computed, signal } from '@angular/core';

export interface SessionUser {
  username: string;
  groups: string[];
  displayName: string;
  email: string;
  expiresAt: number;
}

export type SessionState = 'loading' | 'authenticated' | 'anonymous' | 'expired' | 'unreachable';

/** Outcome of a local-account sign-in. */
export type LocalLoginResult = 'ok' | 'refused' | 'forbidden' | 'unreachable';

interface SessionResponse {
  authenticated: boolean;
  mode?: string;
  username?: string;
  groups?: string[];
  displayName?: string;
  email?: string;
  expiresAt?: number;
  csrfToken?: string;
}

/**
 * Holds the browser's view of the gateway session. The session itself lives
 * in the gateway; the browser only keeps the CSRF token in memory (never in
 * storage) and the display attributes of the signed-in user.
 */
/** Raised when the gateway did not confirm the end of the session. */
export class LogoutError extends Error {}

@Injectable({ providedIn: 'root' })
export class SessionService {
  private readonly csrf = signal<string | null>(null);
  readonly state = signal<SessionState>('loading');
  readonly user = signal<SessionUser | null>(null);
  readonly authMode = signal<string>('');
  readonly authenticated = computed(() => this.state() === 'authenticated');

  csrfToken(): string | null {
    return this.csrf();
  }

  /** Loads the session from the gateway. Never throws. */
  async load(fetchFn: typeof fetch = fetch): Promise<void> {
    try {
      const res = await fetchFn('/auth/session', {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      });
      if (res.status !== 200 && res.status !== 401) {
        this.state.set('unreachable');
        return;
      }
      const body = (await res.json()) as SessionResponse;
      this.authMode.set(body.mode ?? '');
      if (!body.authenticated || !body.csrfToken || !body.username) {
        this.clear('anonymous');
        return;
      }
      this.csrf.set(body.csrfToken);
      this.user.set({
        username: body.username,
        groups: body.groups ?? [],
        displayName: body.displayName || body.username,
        email: body.email ?? '',
        expiresAt: body.expiresAt ?? 0,
      });
      this.state.set('authenticated');
    } catch {
      this.state.set('unreachable');
    }
  }

  /** Called by the transport when the gateway reports the session ended. */
  markExpired(): void {
    if (this.state() === 'authenticated') {
      this.clear('expired');
    }
  }

  loginUrl(redirect: string): string {
    return '/auth/login?redirect=' + encodeURIComponent(redirect.startsWith('/') ? redirect : '/');
  }

  login(redirect: string): void {
    window.location.assign(this.loginUrl(redirect));
  }

  /**
   * Signs in with a local account (ADR-0011). The gateway answers every
   * refusal the same way (wrong password, unknown or disabled account,
   * lockout), so the result does not say which it was. The password is
   * sent once and never kept.
   */
  async loginLocal(
    username: string,
    password: string,
    fetchFn: typeof fetch = fetch,
  ): Promise<LocalLoginResult> {
    let res: Response;
    try {
      res = await fetchFn('/auth/local/login', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Forge-Login': '1' },
        body: JSON.stringify({ username, password }),
      });
    } catch {
      return 'unreachable';
    }
    if (res.status === 204 || res.status === 200) {
      await this.load(fetchFn);
      return this.authenticated() ? 'ok' : 'unreachable';
    }
    if (res.status === 401 || res.status === 429) {
      return 'refused';
    }
    if (res.status === 403) {
      // Origin or login header refused: a deployment problem, not a password one.
      return 'forbidden';
    }
    return 'unreachable';
  }

  /**
   * Ends the session at the gateway. Local state is cleared only once the
   * gateway confirms the session is gone (2xx, or 401 when it had already
   * ended); otherwise this throws and the user stays signed in, so a failed
   * sign-out is never presented as a successful one.
   * Resolves to the IdP end-session URL, if any.
   */
  async logout(fetchFn: typeof fetch = fetch): Promise<string | null> {
    const token = this.csrf();
    let res: Response;
    try {
      res = await fetchFn('/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: token ? { 'X-Forge-CSRF': token } : {},
      });
    } catch {
      throw new LogoutError(
        'Sign-out failed: the gateway could not be reached. You are still signed in.',
      );
    }
    if (res.status === 401) {
      this.clear('anonymous');
      return null;
    }
    if (!res.ok) {
      throw new LogoutError(
        `Sign-out failed (HTTP ${res.status}). You are still signed in; try again.`,
      );
    }
    let endSessionUrl: string | null = null;
    try {
      const body = (await res.json()) as { endSessionUrl?: string };
      endSessionUrl = body.endSessionUrl ?? null;
    } catch {
      // The session ended; the body is optional.
    }
    this.clear('anonymous');
    return endSessionUrl;
  }

  private clear(next: SessionState): void {
    this.csrf.set(null);
    this.user.set(null);
    this.state.set(next);
  }
}
