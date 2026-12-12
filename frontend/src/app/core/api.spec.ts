import { TestBed } from '@angular/core/testing';
import { Code, ConnectError, type UnaryRequest, type UnaryResponse } from '@connectrpc/connect';

import { ActivityService } from './activity.service';
import { sessionInterceptor } from './api';
import { SessionService } from './session.service';

describe('sessionInterceptor', () => {
  it('marks requests that no user input preceded', async () => {
    const activity = TestBed.inject(ActivityService);
    const intercept = sessionInterceptor(TestBed.inject(SessionService), activity);
    const background = async (fail = false) => {
      const req = { header: new Headers() } as UnaryRequest;
      await intercept(async () => {
        if (fail) {
          throw new ConnectError('gone', Code.Unavailable);
        }
        return {} as UnaryResponse;
      })(req).catch(() => undefined);
      return req.header.get('X-Forge-Background') === '1';
    };

    expect(await background()).toBe(true);
    activity.record();
    // The gateway may not have seen a request that failed.
    expect(await background(true)).toBe(false);
    expect(await background()).toBe(false);
    expect(await background()).toBe(true);

    // Only real input counts, not events a script dispatches.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    expect(await background()).toBe(true);
  });
});
