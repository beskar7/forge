import { DestroyRef, EnvironmentInjector, Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Code } from '@connectrpc/connect';

import { FakeResourceClient, type WatchStep } from '../../testing/fake-resource-client';
import { physicalHost } from '../../testing/fixtures';
import type { PhysicalHost } from './k8s';
import { Kinds } from './kinds';
import { FLUSH_MS, backoffDelay, createLiveList, type LiveListOptions } from './live-list';
import { AWAY_AFTER_MS, TabVisibility } from './tab-visibility';

describe('backoffDelay', () => {
  it('grows exponentially with jitter between half and full cap', () => {
    expect(backoffDelay(0, () => 0)).toBe(500);
    expect(backoffDelay(0, () => 1)).toBe(1000);
    expect(backoffDelay(3, () => 0)).toBe(4000);
    expect(backoffDelay(3, () => 1)).toBe(8000);
  });

  it('caps at 30 seconds', () => {
    expect(backoffDelay(20, () => 1)).toBe(30_000);
    expect(backoffDelay(20, () => 0)).toBe(15_000);
  });
});

function start(client: FakeResourceClient, opts: LiveListOptions = {}) {
  const injector = TestBed.inject(Injector);
  const list = createLiveList<PhysicalHost>(
    client.asClient(),
    Kinds.PhysicalHost,
    opts,
    TestBed.inject(EnvironmentInjector).get(DestroyRef),
    injector,
  );
  TestBed.tick();
  return list;
}

const names = (l: { items: () => PhysicalHost[] }) =>
  l
    .items()
    .map((h) => h.metadata.name)
    .sort();

describe('createLiveList', () => {
  it('lists, then applies watch events from the list resource version', async () => {
    const b = physicalHost('b');
    const client = new FakeResourceClient(
      [[physicalHost('a'), b]],
      [
        [
          { type: 'ADDED', object: physicalHost('c'), rv: '101' },
          { type: 'MODIFIED', object: { ...b, status: { state: 'InUse' } }, rv: '102' },
          { type: 'DELETED', object: physicalHost('a'), rv: '103' },
        ],
      ],
    );
    const l = start(client);
    await vi.waitFor(() => expect(names(l)).toEqual(['b', 'c']));
    expect(l.status()).toBe('live');
    expect(client.watchCalls[0].resourceVersion).toBe('100');
    expect(l.items().find((h) => h.metadata.name === 'b')?.status?.state).toBe('InUse');
  });

  it('shows a burst of changes in a few steps', async () => {
    vi.useFakeTimers();
    try {
      const burst = Array.from({ length: 300 }, (_, i) => [
        { type: 'ADDED' as const, object: physicalHost(`h${i}`) },
        { wait: 1 },
      ]).flat();
      const l = start(new FakeResourceClient([[physicalHost('a')]], [burst]));
      const seen = new Set<number>();
      for (let t = 0; t < 300 + 2 * FLUSH_MS; t += 5) {
        await vi.advanceTimersByTimeAsync(5);
        seen.add(l.items().length);
      }
      expect(l.items()).toHaveLength(301);
      expect(seen.size).toBeLessThanOrEqual(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes a watch the server ended from the last resource version', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')]],
      [[{ type: 'BOOKMARK', rv: '150' }, { end: true }], []],
    );
    start(client);
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(2), { timeout: 3000 });
    expect(client.watchCalls[1].resourceVersion).toBe('150');
    expect(client.listCalls.length).toBe(1);
  });

  it('backs off when a watch closes at once without events', async () => {
    const client = new FakeResourceClient([[physicalHost('a')]], [[{ end: true }], []]);
    start(client);
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(client.watchCalls.length).toBe(1); // first retry waits at least 500 ms
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(2), { timeout: 2000 });
  });

  it('retries a watch the server cancelled (gateway shutting down)', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')], [physicalHost('a'), physicalHost('b')]],
      [[{ error: Code.Canceled }], []],
    );
    const l = start(client);
    // Backs off, relists and watches again instead of stopping silently.
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(2), { timeout: 3000 });
    expect(client.listCalls.length).toBe(2);
    await vi.waitFor(() => expect(l.status()).toBe('live'));
    expect(names(l)).toEqual(['a', 'b']);
  });

  describe('retries', () => {
    const refused = (): WatchStep[] => [{ error: Code.Unavailable }];
    const times = <T>(n: number, f: () => T): T[] => Array.from({ length: n }, f);
    const a = () => [physicalHost('a')];
    const run = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(1); // the longest waits
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it('lists less and less often while lists fail', async () => {
      const client = new FakeResourceClient([...times(5, () => Code.Unavailable), a()], [[]]);
      const l = start(client);
      await run(30.5);
      expect(client.listCalls.length).toBe(5); // after 0, 1, 3, 7 and 15 seconds
      await run(1);
      expect(l.status()).toBe('live');
    });

    it('lists less and less often while streams are refused', async () => {
      const client = new FakeResourceClient(times(50, a), [...times(8, refused), []]);
      const l = start(client);
      await run(60);
      expect(client.listCalls.length).toBe(6); // after 0, 1, 3, 7, 15 and 31 seconds
      expect(names(l)).toEqual(['a']);
      await run(90);
      expect(client.openWatches).toBe(1);
      expect(l.status()).toBe('live');
    });

    it('does not take a slow refusal for a stream that worked', async () => {
      const client = new FakeResourceClient(
        times(50, a),
        times(50, (): WatchStep[] => [{ answerAfter: 5000 }, ...refused()]),
      );
      start(client);
      await run(120);
      expect(client.listCalls.length).toBeLessThanOrEqual(8);
    });

    it.each<[string, number, WatchStep[], WatchStep[]]>([
      ['broke after a minute', 60, [{ wait: 60_000 }, ...refused()], []],
      ['ended after a minute', 60, [{ wait: 60_000 }, { end: true }], refused()],
      ['brought an event', 1, [{ type: 'BOOKMARK', rv: '150' }, { wait: 1000 }, ...refused()], []],
    ])('waits briefly again after a stream that %s', async (_, seconds, stream, next) => {
      const client = new FakeResourceClient(times(9, a), [...times(4, refused), stream, next, []]);
      start(client);
      await run(15.5); // the fifth stream is open
      expect(client.watchCalls.length).toBe(5);
      await run(seconds + 1);
      expect(client.watchCalls.length).toBeGreaterThanOrEqual(next.length ? 7 : 6);
      expect(client.openWatches).toBe(1);
    });

    it('waits between streams that each bring one event and end', async () => {
      const client = new FakeResourceClient(
        [a()],
        times(99, (): WatchStep[] => [{ type: 'BOOKMARK', rv: '150' }, { end: true }]),
      );
      start(client);
      await run(10);
      expect(client.watchCalls.length).toBe(11); // one a second
      expect(client.listCalls.length).toBe(1);
    });

    it.each<[string, WatchStep[]]>([
      ['that brought an event', [{ type: 'BOOKMARK', rv: '150' }]],
      ['that was quiet for a minute', [{ wait: 60_000 }]],
    ])('lists at once when the version expires after a stream %s', async (_, stream) => {
      const client = new FakeResourceClient(times(9, a), [
        [{ error: Code.OutOfRange }],
        [...stream, { error: Code.OutOfRange }],
        [],
      ]);
      start(client);
      await run(60.5);
      expect(client.listCalls.length).toBe(3);
      expect(client.openWatches).toBe(1);
    });

    it('waits when a fresh version has expired again', async () => {
      const client = new FakeResourceClient(
        times(99, a),
        times(99, (): WatchStep[] => [{ error: Code.OutOfRange }]),
      );
      start(client);
      await run(10);
      expect(client.listCalls.length).toBeLessThanOrEqual(6);
    });

    // The compiled `for await` once kept the error of an earlier stream.
    it('forgets an expired version when later streams end', async () => {
      const client = new FakeResourceClient(times(99, a), [
        [{ error: Code.OutOfRange }],
        ...times(90, (): WatchStep[] => [{ end: true }]),
      ]);
      const l = start(client);
      await run(10);
      expect(client.listCalls.length).toBe(2);
      expect(client.watchCalls.length).toBeLessThanOrEqual(6);
      expect(l.error()).toBeNull();
    });
  });

  it('relists when the resource version expired', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')], [physicalHost('b')]],
      [[{ error: Code.OutOfRange }], []],
    );
    const l = start(client);
    await vi.waitFor(() => expect(names(l)).toEqual(['b']));
    expect(client.listCalls.length).toBe(2);
  });

  it.each([Code.PermissionDenied, Code.Unimplemented, Code.NotFound])(
    'stops on terminal error %s',
    async (code) => {
      const client = new FakeResourceClient([code]);
      const l = start(client);
      await vi.waitFor(() => expect(l.status()).toBe('error'));
      expect(l.error()).toBeTruthy();
      expect(l.denied()).toBe(code === Code.PermissionDenied);
      await new Promise((r) => setTimeout(r, 20));
      expect(client.listCalls.length).toBe(1);
    },
  );

  it('drops what it listed when a relist is refused', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')], Code.PermissionDenied],
      [[{ error: Code.OutOfRange }]],
    );
    const l = start(client);
    await vi.waitFor(() => expect(l.status()).toBe('error'));
    await vi.waitFor(() => expect(l.items()).toEqual([]));
    expect(l.denied()).toBe(true);
  });

  it('forgets a refusal when the namespace changes', async () => {
    const ns = signal('lab');
    const client = new FakeResourceClient(
      [Code.PermissionDenied, [physicalHost('a', {}, 'other')]],
      [[]],
    );
    const l = start(client, { namespace: ns });
    await vi.waitFor(() => expect(l.denied()).toBe(true));
    ns.set('other');
    TestBed.tick();
    expect(l.denied()).toBe(false);
    await vi.waitFor(() => expect(names(l)).toEqual(['a']));
    expect(l.denied()).toBe(false);
  });

  it('clears items and relists when the namespace changes', async () => {
    const ns = signal('lab');
    let release!: (v: PhysicalHost[]) => void;
    const pending = new Promise<PhysicalHost[]>((r) => (release = r));
    const client = new FakeResourceClient([[physicalHost('a', {}, 'lab')], pending], [[], []]);
    const l = start(client, { namespace: ns });
    await vi.waitFor(() => expect(names(l)).toEqual(['a']));
    ns.set('other');
    TestBed.tick();
    await vi.waitFor(() => expect(client.listCalls.length).toBe(2));
    expect(l.status()).toBe('loading');
    expect(l.items()).toEqual([]); // nothing from 'lab' while 'other' loads
    release([physicalHost('z', {}, 'other')]);
    await vi.waitFor(() => expect(names(l)).toEqual(['z']));
    expect(client.listCalls.map((c) => c.namespace)).toEqual(['lab', 'other']);
  });

  it('marks the list truncated at the item cap', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a'), physicalHost('b'), physicalHost('c')]],
      [[]],
    );
    const l = start(client, { maxItems: 2 });
    await vi.waitFor(() => expect(l.status()).toBe('live'));
    expect(l.items().length).toBe(2);
    expect(l.truncated()).toBe(true);
  });

  describe('in a tab out of sight', () => {
    let visibility: DocumentVisibilityState = 'visible';
    const show = (v: DocumentVisibilityState) => {
      visibility = v;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    beforeEach(() => {
      visibility = 'visible';
      vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    const settle = () => vi.advanceTimersByTimeAsync(FLUSH_MS + 50);

    it('closes the stream after a while and resumes where it stopped', async () => {
      const client = new FakeResourceClient(
        [[physicalHost('a')]],
        [
          [{ type: 'ADDED', object: physicalHost('b'), rv: '120' }],
          [{ type: 'ADDED', object: physicalHost('c'), rv: '130' }],
        ],
      );
      const l = start(client);
      await settle();
      expect(client.openWatches).toBe(1);
      show('hidden');
      await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS - 1000);
      expect(client.openWatches).toBe(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(client.openWatches).toBe(0);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(client.watchCalls.length).toBe(1);
      expect(client.listCalls.length).toBe(1);
      expect(names(l)).toEqual(['a', 'b']);
      expect(l.error()).toBeNull();

      show('visible');
      await settle();
      expect(client.watchCalls.map((w) => w.resourceVersion)).toEqual(['100', '120']);
      expect(client.listCalls.length).toBe(1);
      expect(names(l)).toEqual(['a', 'b', 'c']);
      expect(l.status()).toBe('live');
    });

    it('keeps resuming without a new list when the server ends later streams', async () => {
      const quiet = (): WatchStep[] => [{ wait: 360_000 }, { end: true }];
      const client = new FakeResourceClient([[physicalHost('a')]], [[], quiet(), quiet(), []]);
      const l = start(client);
      await settle();
      show('hidden');
      await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS);
      show('visible');
      for (let minute = 0; minute < 13; minute++) {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(l.error()).toBeNull();
        expect(l.status()).toBe('live');
      }
      expect(client.watchCalls.length).toBe(4);
      expect(client.listCalls.length).toBe(1);
    });

    it('tries at once, and then with short waits, when somebody looks again', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      const refused = (): WatchStep[] => [{ error: Code.Unavailable }];
      const client = new FakeResourceClient(
        [[physicalHost('a')], ...Array.from({ length: 40 }, () => Code.Unavailable)],
        [refused(), refused(), []],
      );
      start(client);
      show('hidden');
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 5000); // waits of 30 seconds by now
      const before = client.listCalls.length;
      show('visible');
      await vi.advanceTimersByTimeAsync(1);
      expect(client.listCalls.length).toBe(before + 1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(client.listCalls.length).toBe(before + 2);
    });

    it('keeps the stream through a short absence', async () => {
      const client = new FakeResourceClient([[physicalHost('a')]], [[], []]);
      start(client);
      await settle();
      show('hidden');
      await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS / 2);
      show('visible');
      await vi.advanceTimersByTimeAsync(2 * AWAY_AFTER_MS);
      expect(client.watchCalls.length).toBe(1);
      expect(client.openWatches).toBe(1);
    });

    it('lists again when the version expired meanwhile', async () => {
      const client = new FakeResourceClient(
        [[physicalHost('a')], [physicalHost('z')]],
        [[], [{ error: Code.OutOfRange }], []],
      );
      const l = start(client);
      await settle();
      show('hidden');
      await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS);
      show('visible');
      await settle();
      expect(names(l)).toEqual(['z']);
      expect(client.openWatches).toBe(1);
    });

    it('loads the list, but opens no stream, and does not spin on errors', async () => {
      TestBed.inject(TabVisibility);
      show('hidden');
      await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS);
      const client = new FakeResourceClient([Code.Unavailable, [physicalHost('a')]], [[]]);
      const l = start(client);
      await settle();
      expect(client.listCalls.length).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(client.listCalls.length).toBe(2);
      expect(names(l)).toEqual(['a']);
      expect(client.watchCalls.length).toBe(0);
      show('visible');
      await settle();
      expect(client.openWatches).toBe(1);
    });

    it('stops for good when the list is dropped while away', async () => {
      const ns = signal('lab');
      const client = new FakeResourceClient([[physicalHost('a')], [physicalHost('b')]], [[], []]);
      start(client, { namespace: ns });
      await settle();
      show('hidden');
      await vi.advanceTimersByTimeAsync(AWAY_AFTER_MS);
      ns.set('other');
      TestBed.tick();
      await settle();
      show('visible');
      await settle();
      expect(client.openWatches).toBe(1); // of the new namespace only
    });
  });
});
