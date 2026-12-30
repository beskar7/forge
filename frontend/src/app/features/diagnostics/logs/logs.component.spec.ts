import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';

import { FakeSystemClient } from '../../../../testing/system-client';
import { SYSTEM_CLIENT } from '../../../core/api';
import {
  GetControllerLogResponseSchema,
  LogLineSchema,
  LogLine_Kind,
} from '../../../gen/forge/v1alpha1/system_pb';
import { logRow, remarks } from './log-view';
import { LogsComponent } from './logs.component';

const line = (message: string, over: object = {}) => ({
  kind: LogLine_Kind.LINE,
  time: '2026-12-30T10:11:12.123456789Z',
  level: 'info',
  message,
  ...over,
});

function twoControllers(): FakeSystemClient {
  const client = new FakeSystemClient();
  client.health = {
    namespaces: [
      {
        namespace: 'capb7-system',
        components: [
          {
            deployment: 'b7',
            provider: 'infrastructure-beskar7',
            pods: [{ name: 'b7-1' }, { name: 'b7-2' }],
          },
        ],
      },
      {
        namespace: 'capi-system',
        components: [{ deployment: 'capi', pods: [{ name: 'capi-1' }] }],
      },
    ],
  };
  client.log = { container: 'manager', asked: 2, lines: [line('first'), line('second')] };
  return client;
}

async function open(client: FakeSystemClient, query: Record<string, string> = {}) {
  TestBed.configureTestingModule({
    imports: [LogsComponent],
    providers: [
      provideRouter([]),
      { provide: SYSTEM_CLIENT, useValue: client.asClient() },
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(query) } },
      },
    ],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const f = TestBed.createComponent(LogsComponent);
  const el = f.nativeElement as HTMLElement;
  const text = () => el.textContent?.replace(/\s+/g, ' ') ?? '';
  const shows = (s: string) =>
    vi.waitFor(() => {
      f.detectChanges();
      expect(text()).toContain(s);
    });
  const select = (label: string, value: string) => {
    const field = [...el.querySelectorAll('label')].find((l) => l.textContent?.includes(label))!;
    const c = field.querySelector<HTMLSelectElement | HTMLInputElement>('select, input')!;
    c.value = value;
    c.dispatchEvent(new Event(c.tagName === 'SELECT' ? 'change' : 'input'));
    f.detectChanges();
  };
  const rows = () => [...el.querySelectorAll('li .text')].map((r) => r.textContent);
  return { f, el, text, shows, select, rows, navigate };
}

@Component({ template: 'hosts' })
class HostsStub {}

describe('LogsComponent', () => {
  it('opens no log and stays away when the reader left during the lookup', async () => {
    const client = twoControllers();
    const answer = client.getComponentHealth.bind(client);
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => (release = done));
    client.getComponentHealth = async () => {
      await held;
      return answer();
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'diagnostics/logs', component: LogsComponent },
          { path: 'hosts', component: HostsStub },
        ]),
        { provide: SYSTEM_CLIENT, useValue: client.asClient() },
      ],
    });
    const harness = await RouterTestingHarness.create('/diagnostics/logs');
    await harness.navigateByUrl('/hosts');
    release();
    await new Promise((done) => setTimeout(done, 20));
    expect(TestBed.inject(Router).url).toBe('/hosts');
    expect(client.logRequests).toEqual([]);
  });

  it('reads the log the address names, and warns', async () => {
    const client = twoControllers();
    const page = await open(client, {
      namespace: 'capi-system',
      deployment: 'capi',
      pod: 'capi-1',
    });
    await page.shows('second');
    expect(client.logRequests).toEqual([
      { namespace: 'capi-system', deployment: 'capi', pod: 'capi-1', previous: false, lines: 500 },
    ]);
    expect(page.text()).toContain('Treat it as confidential');
    expect(page.rows()).toEqual(['first', 'second']);
  });

  it('reads another Pod, the previous run and more lines, and keeps the choice in the address', async () => {
    const client = twoControllers();
    const page = await open(client);
    await page.shows('second');
    page.select('Pod', 'b7-2');
    await page.shows('second');
    page.select('Container run', 'previous');
    await page.shows('second');
    page.select('Lines', '2000');
    await page.shows('second');
    expect(client.logRequests.at(-1)).toEqual({
      namespace: 'capb7-system',
      deployment: 'b7',
      pod: 'b7-2',
      previous: true,
      lines: 2000,
    });
    expect(page.navigate.mock.lastCall![1]).toMatchObject({
      queryParams: { namespace: 'capb7-system', deployment: 'b7', pod: 'b7-2' },
      replaceUrl: true,
    });
    // Another Pod starts with its current run.
    page.select('Controller', 'capi-system/capi');
    await page.shows('second');
    expect(client.logRequests.at(-1)).toMatchObject({ pod: 'capi-1', previous: false });
  });

  it('filters in the browser, also by field, without another request', async () => {
    const client = twoControllers();
    client.log = {
      asked: 2,
      lines: [line('one', { fields: [{ name: 'host', value: 'Worker-01' }] }), line('two')],
    };
    const page = await open(client);
    await page.shows('two');
    page.select('Filter these lines', 'worker-01');
    expect(page.rows()).toEqual(['one  host=Worker-01']);
    expect(page.text()).toContain('1 of 2 lines');
    page.select('Filter these lines', 'nothing');
    expect(page.text()).toContain('No line matches the filter.');
    expect(client.logRequests).toHaveLength(1);
  });

  it('shows markup in a line as text', async () => {
    const client = twoControllers();
    client.log = { lines: [line('<img src=x onerror=alert(1)> https://evil.example')] };
    const page = await open(client);
    await page.shows('<img src=x');
    expect(page.el.querySelectorAll('li img, li a')).toHaveLength(0);
  });

  it('shows no old lines beside an error', async () => {
    const client = twoControllers();
    const page = await open(client);
    await page.shows('second');
    client.onLog = () => {
      throw new ConnectError('there is no previous container', Code.FailedPrecondition);
    };
    page.select('Container run', 'previous');
    await page.shows('there is no previous container');
    expect(page.rows()).toEqual([]);
  });

  it('gives up a read when another is chosen, and drops its answer', async () => {
    const client = twoControllers();
    let release = () => undefined as void;
    let given: AbortSignal | undefined;
    client.onLog = (req, signal) => {
      if (req.pod === 'b7-1') {
        given = signal;
        return new Promise<void>((r) => (release = r));
      }
      return undefined;
    };
    const page = await open(client);
    await page.shows('Reading the log…');
    client.log = { container: 'manager', lines: [line('of the other')] };
    page.select('Pod', 'b7-2');
    expect(given?.aborted).toBe(true);
    await page.shows('of the other');
    client.log = { lines: [line('late')] };
    release();
    await new Promise((r) => setTimeout(r, 10));
    page.f.detectChanges();
    expect(page.rows()).toEqual(['of the other']);
  });

  it('waits when the gateway is still busy with the last read', async () => {
    vi.useFakeTimers();
    try {
      const client = twoControllers();
      let busy = 2;
      client.onLog = () => {
        if (busy-- > 0) {
          throw new ConnectError('too many open requests', Code.ResourceExhausted);
        }
      };
      const page = await open(client);
      await vi.advanceTimersByTimeAsync(5000);
      page.f.detectChanges();
      expect(page.rows()).toEqual(['first', 'second']);
      busy = 100;
      const calls = client.logRequests.length;
      page.select('Pod', 'b7-2');
      await vi.advanceTimersByTimeAsync(60_000);
      page.f.detectChanges();
      expect(page.text()).toContain('Too many logs are being read');
      expect(client.logRequests.length - calls).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says when the Pod of a link is gone, and shows another', async () => {
    const page = await open(twoControllers(), {
      namespace: 'capb7-system',
      deployment: 'b7',
      pod: 'b7-old',
    });
    await page.shows('second');
    expect(page.text()).toContain('b7-old no longer exists');
  });

  it('says that controllers are missing for lack of rights, and that no line could be shown', async () => {
    const client = twoControllers();
    client.health.namespaces![1].logsForbidden = true;
    client.log = { container: 'manager', asked: 2, failed: 2, lines: [] };
    const page = await open(client);
    await page.shows('No line could be shown');
    expect(page.text()).toContain('are not listed');
    expect(page.text()).not.toContain('The log is empty');
  });

  it('explains what a user without the right needs, and asks for no log', async () => {
    const client = twoControllers();
    client.health.namespaces!.forEach((n) => (n.logsForbidden = true));
    const page = await open(client);
    await page.shows('You may not read the logs of the controllers');
    expect(client.logRequests).toEqual([]);
  });
});

describe('log view', () => {
  const answer = (over: object) => create(GetControllerLogResponseSchema, over);

  it('says what an answer lacks', () => {
    const full = answer({ asked: 500, lines: Array.from({ length: 500 }, () => line('x')) });
    expect(remarks(full, 500)).toEqual([]);
    expect(remarks(answer({ asked: 500, lines: [line('x')] }), 500)[0]).toContain('rotated file');
    expect(remarks(answer({ asked: 50 }), 500)[0]).toContain('only the newest 50');
    const long = remarks(answer({ asked: 500, olderLeftOut: true, failed: 2 }), 500).join(' ');
    expect(long).toContain('older ones were left out');
    expect(long).toContain('2 lines were left out');
    expect(long).not.toContain('rotated');
  });

  it('puts words of its own where there is no line', () => {
    const row = (over: object) => logRow(create(LogLineSchema, over));
    expect(row({ kind: LogLine_Kind.FRAGMENT }).note).toBe(true);
    expect(row({ kind: LogLine_Kind.NODE }).text).toContain('The node');
    expect(row({ kind: 99 as LogLine_Kind, message: 'x' }).text).not.toContain('x ');
    expect(row(line('m', { level: 'error', shortened: true }))).toMatchObject({
      tone: 'error',
      text: 'm (shortened)',
      note: false,
    });
  });
});
