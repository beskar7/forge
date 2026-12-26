import { parse } from 'yaml';

import { ManagerFlag_State } from '../../gen/forge/v1alpha1/system_pb';
import { NS, chartManager, manager, withFlag } from '../../../testing/configuration-fixtures';
import {
  SETTINGS,
  type Drafts,
  advice,
  callbackOnly,
  durationMs,
  exportValues,
  flagChanges,
  helmCommand,
  mappedVersion,
  observe,
  otherFlags,
  problem,
  settingsFor,
} from './settings';

const setting = (id: string) => SETTINGS.find((s) => s.id === id)!;

describe('reading the manager', () => {
  it('sees a chart default install as the chart defaults', () => {
    const m = chartManager();
    for (const s of SETTINGS) {
      expect(observe(s, m, NS), s.id).toEqual({ known: true, value: s.chartDefault });
    }
  });

  it('uses the manager defaults for missing flags', () => {
    const m = manager({});
    expect(observe(setting('webhook'), m, NS)).toEqual({ known: true, value: false });
    // The default URL is this Deployment's Service only under that name.
    expect(observe(setting('urlBase'), m, NS)).toEqual({ known: true, value: '' });
    expect(observe(setting('urlBase'), m, 'other')).toEqual({
      known: true,
      value: 'https://capb7-controller-manager.capb7-system.svc:8082',
    });
  });

  it('reads --namespace as the watched namespace', () => {
    expect(observe(setting('watchNamespaces'), manager({ namespace: 'a' }), NS)).toEqual({
      known: true,
      value: ['a'],
    });
    expect(
      observe(setting('watchNamespaces'), manager({ namespace: 'a', 'watch-namespaces': 'b' }), NS)
        .known,
    ).toBe(false);
  });

  it('does not guess', () => {
    const unresolved = withFlag(manager({}), 'enable-host-pools', ManagerFlag_State.UNRESOLVED);
    expect(observe(setting('hostPools'), unresolved, NS).known).toBe(false);
    const redacted = withFlag(manager({}), 'bmc-proxy', ManagerFlag_State.REDACTED, 'http://p:1');
    expect(observe(setting('bmcProxy'), redacted, NS).known).toBe(false);
    expect(observe(setting('hostPools'), manager({ 'enable-host-pools': 'maybe' }), NS).known).toBe(
      false,
    );
    const incomplete = manager({ 'enable-host-pools': 'true' }, { incomplete: true });
    expect(observe(setting('hostPools'), incomplete, NS)).toEqual({ known: true, value: true });
    expect(observe(setting('bmcProxy'), incomplete, NS).known).toBe(false);
  });
});

describe('exportValues', () => {
  const values = (m: ReturnType<typeof manager>, drafts: Drafts = {}) =>
    parse(exportValues(m, NS, drafts).yaml) as unknown;

  it('is empty for a default chart install', () => {
    expect(values(chartManager())).toEqual({});
  });

  it('holds what differs from the chart defaults', () => {
    const m = manager({
      'bootstrap-url-base': 'https://b7.example.com:8082',
      'watch-namespaces': 'a, b,a',
      'enable-host-pools': 'true',
      'trusted-proxies': '10.0.0.0/8',
      'cleaning-timeout': '25m',
    });
    expect(values(m)).toEqual({
      bootstrap: { urlBase: 'https://b7.example.com:8082' },
      watchNamespaces: ['a', 'b'],
      hostPools: { enabled: true },
      callback: { trustedProxies: ['10.0.0.0/8'] },
      cleaning: { timeout: '25m' },
      // The manager runs without the webhook, which the chart turns on.
      webhook: { enabled: false },
    });
  });

  it('writes a change back to the default, which the release would otherwise keep', () => {
    const m = chartManager({ 'enable-host-pools': 'true', 'watch-namespaces': 'a' });
    expect(values(m, { hostPools: false, watchNamespaces: [] })).toEqual({
      hostPools: { enabled: false },
      watchNamespaces: [],
    });
  });

  it('has the onboarding timeout only for a manager that knows it', () => {
    const at = (version: string) => ({ ...chartManager(), version });
    const draft = { onboardingTimeout: '15m' };
    expect(values(at('v0.16.0'), draft)).toEqual({ onboarding: { timeout: '15m' } });
    expect(flagChanges(at('v0.16.0'), NS, draft).set).toEqual(['--onboarding-timeout=15m']);
    expect(values(at('v0.15.1'), draft)).toEqual({});
    expect(settingsFor(at('v0.15.1')).map((s) => s.id)).not.toContain('onboardingTimeout');
    expect(settingsFor(at('sha256:abc'))).toEqual(SETTINGS);
    expect(problem(setting('onboardingTimeout'), '0s')).not.toBeNull();
    expect(problem(setting('onboardingTimeout'), '45m')).toBeNull();
  });

  it('has the limit on inspections from Beskar7 v0.17', () => {
    const at = (version: string) => ({ ...chartManager(), version });
    const draft = { onboardingMax: '0' };
    expect(values(at('v0.17.0-rc.1'), draft)).toEqual({ onboarding: { maxConcurrent: '0' } });
    expect(flagChanges(at('v0.17.0'), NS, draft).set).toEqual([
      '--max-concurrent-host-inspections=0',
    ]);
    // An older manager exits when it is given the flag.
    expect(values(at('v0.16.1'), draft)).toEqual({});
    expect(problem(setting('onboardingMax'), '10')).toBeNull();
    for (const bad of ['-1', '1.5', 'ten', '08', '010', '00']) {
      expect(problem(setting('onboardingMax'), bad), bad).not.toBeNull();
    }
    expect(advice(draft, new Set(['onboardingMax'])).join(' ')).toContain('Without a limit');
    expect(advice({ onboardingMax: '10' }, new Set(['onboardingMax']))).toEqual([]);
  });

  it('ignores a change that is none', () => {
    expect(values(chartManager(), { hostPools: false, cleaningTimeout: '' })).toEqual({});
  });

  it('quotes names another YAML version reads as numbers', () => {
    expect(exportValues(manager({ 'watch-namespaces': '0o7' }), NS, {}).yaml).toContain('- "0o7"');
  });

  it('keeps a comment on one line whatever the gateway sends', () => {
    const m = withFlag(chartManager(), 'x\nhostPools: {}', ManagerFlag_State.UNKNOWN_FLAG);
    expect(parse(exportValues(m, NS, {}).yaml)).toEqual({});
  });

  it('leaves out and names what it could not read', () => {
    const m = withFlag(
      chartManager({ 'deployment-timeout': '45m' }),
      'bmc-proxy',
      ManagerFlag_State.REDACTED,
      'http://proxy:3128',
    );
    const out = exportValues(m, NS, {});
    expect(parse(out.yaml)).toEqual({});
    expect(out.omitted.map((o) => o.helm)).toEqual(['bmcProxy']);
    expect(out.yaml).toContain('# Not included: bmcProxy;');
    expect(out.yaml).toContain('no value for --deployment-timeout');
    expect(values(m, { bmcProxy: '' })).toEqual({ bmcProxy: '' });
  });
});

describe('problem', () => {
  const cases: [string, string | string[], boolean][] = [
    ['urlBase', '', true],
    ['urlBase', 'https://b7.example.com:8082', true],
    ['urlBase', 'http://b7.example.com', false],
    ['urlBase', 'b7.example.com:8082', false],
    ['bmcProxy', 'http://proxy:3128', true],
    ['bmcProxy', 'https://proxy/', true],
    ['bmcProxy', 'http://proxy/path', false],
    ['bmcProxy', 'http://proxy:0', false],
    ['bmcProxy', 'http://proxy:99999', false],
    ['bmcProxy', 'socks5://proxy', false],
    ['bmcProxy', 'http:/proxy', false],
    ['cleaningImageURL', 'http://images.example.com/inspector', true],
    ['cleaningImageURL', 'http://images.example.com/i?sig=x', false],
    ['cleaningTimeout', '25m', true],
    ['cleaningTimeout', '1m30s', true],
    ['cleaningTimeout', '30m', false],
    ['cleaningTimeout', '0s', false],
    ['cleaningTimeout', '25', false],
    ['trustedProxies', ['10.0.0.0/8', '192.0.2.1', '2001:db8::/32'], true],
    ['trustedProxies', ['10.0.0.0/33'], false],
    ['trustedProxies', ['10.0.0.256'], false],
    ['trustedProxies', ['proxy.example.com'], false],
    ['watchNamespaces', ['a', 'b-1'], true],
    ['watchNamespaces', ['A'], false],
  ];
  for (const [id, value, ok] of cases) {
    it(`${ok ? 'accepts' : 'refuses'} ${id} ${JSON.stringify(value)}`, () => {
      expect(problem(setting(id), value) === null).toBe(ok);
    });
  }

  it('refuses credentials without repeating them', () => {
    for (const v of ['http://u:hunter2@proxy:3128', 'u:hunter2@proxy:3128']) {
      const p = problem(setting('bmcProxy'), v);
      expect(p).toBeTruthy();
      expect(p).not.toContain('hunter2');
    }
  });
});

describe('the rest', () => {
  it('reads Go durations', () => {
    expect(durationMs('1h2m3.5s')).toBe(3723500);
    expect(durationMs('20m0s')).toBe(durationMs('20m'));
    expect(durationMs('20')).toBeNull();
  });

  it('marks flags a chart install would lose', () => {
    const m = withFlag(
      chartManager({ 'inspection-timeout': '600s', 'max-concurrent-reconciles': '4' }),
      'new-flag',
      ManagerFlag_State.UNKNOWN_FLAG,
    );
    expect(
      otherFlags(m)
        .filter((f) => f.lost)
        .map((f) => f.name),
    ).toEqual(['max-concurrent-reconciles', 'new-flag']);
  });

  it('says why a flag has no value', () => {
    const m = withFlag(chartManager(), 'leader-elect', ManagerFlag_State.REDACTED);
    expect(otherFlags(m).find((f) => f.name === 'leader-elect')?.note).toContain('does not show');
  });

  it('recognizes a callback-only instance as the manager does', () => {
    expect(callbackOnly(manager({ controllers: ' None ' }))).toBe(true);
    expect(callbackOnly(manager({ controllers: 'all' }))).toBe(false);
    expect(callbackOnly(manager({}))).toBe(false);
  });

  it('lists argument changes for an install without Helm', () => {
    const m = manager({ namespace: 'a', 'bmc-proxy': 'http://p:1' });
    expect(
      flagChanges(m, NS, { watchNamespaces: ['a', 'b'], bmcProxy: '', hostPools: true }),
    ).toEqual({
      remove: ['--namespace', '--bmc-proxy'],
      set: ['--watch-namespaces=a,b', '--enable-host-pools=true'],
    });
  });

  it('builds the command from plain names only', () => {
    expect(helmCommand(chartManager())).toBe(
      'helm upgrade beskar7 beskar7/beskar7 --namespace capb7-system --version 0.14.0 --reset-then-reuse-values --values beskar7-values.yaml',
    );
    const odd = helmCommand(
      chartManager({}, { helmRelease: 'x; rm -rf ~', helmChart: 'beskar7-$(id)' }),
    );
    expect(odd).toContain('helm upgrade RELEASE ');
    expect(odd).toContain('--version CHART_VERSION');
    expect(helmCommand(manager({}))).toBeNull();
  });

  it('warns about a callback URL only when it changes', () => {
    const url = { urlBase: 'https://b7.example.com' };
    expect(advice(url, new Set())).toEqual([]);
    expect(advice(url, new Set(['urlBase'])).join()).toContain('callback.externalNames');
    expect(advice({ urlBase: '' }, new Set(['urlBase'])).join()).toContain('cluster-internal');
  });

  it('warns when the network policy of the chart would block the proxy', () => {
    const changed = new Set(['bmcProxy']);
    expect(advice({ bmcProxy: 'http://p:3128' }, changed).join()).toContain('networkPolicy');
    expect(advice({ bmcProxy: 'https://p' }, changed).join()).not.toContain('networkPolicy');
    // Allowed from chart 0.15 only.
    expect(advice({ bmcProxy: 'http://p:6443' }, changed).join()).toContain('networkPolicy');
  });

  it('keeps 6443 in the list of workload API server ports', () => {
    const on = advice({ nodeProviderID: true }, new Set(['nodeProviderID'])).join();
    expect(on).toContain('every workload API server port other than 443 in');
    expect(on).toContain('0.14 allows 6443 only while it is in that list');
  });

  it('says turning host pools on wipes free labelled hosts', () => {
    const changed = new Set(['hostPools']);
    expect(advice({ hostPools: true }, changed).join()).toContain('wipes every free host');
    expect(advice({ hostPools: false }, changed).join()).not.toContain('wipes');
    expect(advice({ hostPools: true }, new Set()).join()).not.toContain('wipes');
  });

  it('knows the version it was written for', () => {
    expect(mappedVersion('v0.14.2')).toBe(true);
    expect(mappedVersion('v0.15.1')).toBe(true);
    expect(mappedVersion('v0.16.0')).toBe(true);
    expect(mappedVersion('v0.17.0-rc.1')).toBe(true);
    expect(mappedVersion('v0.18.0')).toBe(false);
    expect(mappedVersion('v0.150.0')).toBe(false);
    expect(mappedVersion('sha256:abc')).toBe(false);
  });
});
