import { TestBed } from '@angular/core/testing';

import { ActivityService } from './activity.service';
import { SYSTEM_CLIENT } from './api';
import { SessionService } from './session.service';

function setup(signedIn = true) {
  const getSession = vi
    .fn<(req: object, opts: { headers: Record<string, string> }) => Promise<never>>()
    .mockRejectedValue(new Error('gateway gone'));
  TestBed.configureTestingModule({
    providers: [{ provide: SYSTEM_CLIENT, useValue: { getSession } }],
  });
  if (signedIn) {
    TestBed.inject(SessionService).state.set('authenticated');
  }
  return { activity: TestBed.inject(ActivityService), getSession };
}

describe('ActivityService', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reports input at once, then at most once a minute, and nothing without input', async () => {
    const { activity, getSession } = setup();
    activity.record();
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(getSession.mock.calls[0][1].headers).toEqual({ 'X-Forge-Activity': '1' });

    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      activity.record();
    }
    expect(getSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(getSession).toHaveBeenCalledTimes(2);

    // Unattended, and the reports fail: they are not repeated.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('drops input from before the computer slept', async () => {
    const { activity, getSession } = setup();
    activity.record();
    await vi.advanceTimersByTimeAsync(1000);
    activity.record();
    vi.setSystemTime(Date.now() + 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getSession).toHaveBeenCalledTimes(1);
    activity.record();
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('reports input made after waking while an old report is pending', async () => {
    const { activity, getSession } = setup();
    activity.record();
    await vi.advanceTimersByTimeAsync(1000);
    activity.record();
    vi.setSystemTime(Date.now() + 1_800_000);
    activity.record();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('keeps reporting when the clock is set back', async () => {
    const { activity, getSession } = setup();
    activity.record();
    vi.setSystemTime(Date.now() - 7_200_000);
    activity.record();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getSession).toHaveBeenCalledTimes(2);
  });

  it('sends nothing without a session', () => {
    const { activity, getSession } = setup(false);
    activity.record();
    expect(getSession).not.toHaveBeenCalled();
  });

  it('listens for what assistive technology causes, but not to scripts', () => {
    const { activity, getSession } = setup();
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const stop = activity.start();
    const types = add.mock.calls.map((c) => c[0]);
    expect(types).toEqual(expect.arrayContaining(['pointerdown', 'keydown', 'click', 'input']));
    document.body.click();
    expect(getSession).not.toHaveBeenCalled();
    // The listener itself, with an event the browser vouches for.
    (add.mock.calls[0][1] as (e: object) => void)({ isTrusted: true });
    expect(getSession).toHaveBeenCalledTimes(1);
    stop();
    expect(remove.mock.calls.map((c) => c[0])).toEqual(types);
  });
});
