import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { SYSTEM_CLIENT } from '../../core/api';
import { type ManagerConfiguration, ManagerFlag_State } from '../../gen/forge/v1alpha1/system_pb';
import { NS, chartManager, manager, withFlag } from '../../../testing/configuration-fixtures';
import { ConfigurationComponent } from './configuration.component';

describe('ConfigurationComponent', () => {
  let fixture: ComponentFixture<ConfigurationComponent>;
  let el: HTMLElement;

  async function open(answer: ManagerConfiguration[] | ConnectError): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConfigurationComponent],
      providers: [
        {
          provide: SYSTEM_CLIENT,
          useValue: {
            getComponentConfiguration: async () => {
              if (answer instanceof ConnectError) {
                throw answer;
              }
              return { namespace: NS, managers: answer };
            },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(ConfigurationComponent);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function enter(id: string, value: string): Promise<void> {
    const c = el.querySelector<HTMLInputElement | HTMLSelectElement>(`[id="${id}"]`)!;
    c.value = value;
    c.dispatchEvent(new Event(c.tagName === 'SELECT' ? 'change' : 'input'));
    await settle();
  }

  const values = () => el.querySelector('[aria-label="Helm values"]')?.textContent ?? null;
  const button = (text: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

  it('exports a change and gives the upgrade command', async () => {
    await open([chartManager()]);
    expect(values()).toContain('{}');
    await enter('hostPools', 'true');
    expect(values()).toContain('hostPools:\n  enabled: true');
    expect(el.textContent).toContain('1 setting changed.');
    expect(el.querySelector('[aria-label="Helm command"]')?.textContent).toContain(
      'helm upgrade beskar7 ',
    );
    button('Undo').click();
    await settle();
    expect(values()).toContain('{}');
  });

  it('withholds the file while a value is invalid', async () => {
    await open([chartManager()]);
    await enter('bmcProxy', 'http://u:hunter2@proxy:3128');
    expect(values()).toBeNull();
    expect(el.querySelector('#bmcProxy')?.getAttribute('aria-invalid')).toBe('true');
    expect(el.textContent).not.toContain('hunter2');
    await enter('bmcProxy', 'http://proxy:3128');
    expect(values()).toContain('bmcProxy: "http://proxy:3128"');
  });

  it('keeps list text as typed', async () => {
    await open([chartManager()]);
    await enter('watchNamespaces', 'a, ');
    expect(el.querySelector<HTMLInputElement>('#watchNamespaces')?.value).toBe('a, ');
    expect(values()).toContain('watchNamespaces:\n  - "a"\n');
  });

  it('offers no Helm command for an install from manifests', async () => {
    await open([manager({ 'enable-webhook': 'true' })]);
    await enter('hostPools', 'true');
    expect(el.querySelector('[aria-label="Helm command"]')).toBeNull();
    expect(el.textContent).toContain('two managers would compete');
    expect(el.querySelector('.flags')?.textContent).toContain('--enable-host-pools=true');
  });

  it('leaves out an unreadable setting until the user sets it', async () => {
    await open([withFlag(chartManager(), 'enable-host-pools', ManagerFlag_State.UNRESOLVED)]);
    expect(el.querySelector<HTMLSelectElement>('#hostPools')?.value).toBe('');
    expect(el.textContent).toContain('The file leaves out a setting');
    await enter('hostPools', 'false');
    expect(values()).toContain('hostPools:\n  enabled: false');
  });

  it('does not turn erased text of an unreadable setting into a removal', async () => {
    await open([withFlag(chartManager(), 'bmc-proxy', ManagerFlag_State.REDACTED, 'http://p:1')]);
    await enter('bmcProxy', 'h');
    await enter('bmcProxy', '');
    expect(values()).not.toContain('bmcProxy: ');
    expect(el.textContent).toContain('The file leaves out a setting');
    button('Set to empty').click();
    await settle();
    expect(values()).toContain('bmcProxy: ""');
    expect(el.querySelector('#bmcProxy')?.getAttribute('placeholder')).toContain('Set to empty');
  });

  it('does not take a lone comma for an empty list', async () => {
    await open([withFlag(chartManager(), 'watch-namespaces', ManagerFlag_State.UNRESOLVED)]);
    await enter('watchNamespaces', 'a,');
    await enter('watchNamespaces', ',');
    expect(values()).not.toContain('watchNamespaces: ');
  });

  it('gives no Helm command when Flux manages the release', async () => {
    await open([chartManager({}, { gitopsTool: 'Flux' })]);
    expect(el.querySelector('[aria-label="Helm command"]')).toBeNull();
    expect(el.textContent).toContain('Flux applies the chart here');
  });

  it('offers nothing for a callback-only instance', async () => {
    await open([manager({ controllers: 'none' })]);
    expect(el.textContent).toContain('only serves host callbacks');
    expect(el.querySelector('form')).toBeNull();
    expect(values()).toBeNull();
  });

  it('warns about another version and a running rollout', async () => {
    await open([chartManager({}, { version: 'v0.15.0', rolledOut: false })]);
    expect(el.textContent).toContain('Version v0.15.0 may have other');
    expect(el.textContent).toContain('not fully rolled out');
  });

  it('switches between managers and drops the changes', async () => {
    await open([
      chartManager(),
      chartManager({ 'enable-host-pools': 'true' }, { deployment: 'second' }),
    ]);
    await enter('cleaningTimeout', '25m');
    await enter('manager', 'second');
    expect(values()).toContain('hostPools:');
    expect(values()).not.toContain('cleaning:');
  });

  it('explains a missing permission', async () => {
    await open(new ConnectError('deployments.apps is forbidden', Code.PermissionDenied));
    expect(el.querySelector('[role=alert]')?.textContent).toContain('configuration role');
    expect(values()).toBeNull();
  });

  it('says when no manager was found', async () => {
    await open([]);
    expect(el.textContent).toContain('No Beskar7 manager was found');
  });
});
