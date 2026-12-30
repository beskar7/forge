import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { create } from '@bufbuild/protobuf';

import { SYSTEM_CLIENT } from '../../core/api';
import { CapabilitiesService } from '../../core/capabilities.service';
import { ComponentHealth_State, ComponentPodSchema } from '../../gen/forge/v1alpha1/system_pb';
import { FakeSystemClient } from '../../../testing/system-client';
import { podState, stateView } from './component-view';
import { ComponentsPanelComponent } from './components-panel.component';

function setup(client: FakeSystemClient) {
  TestBed.configureTestingModule({
    imports: [ComponentsPanelComponent],
    providers: [provideRouter([]), { provide: SYSTEM_CLIENT, useValue: client.asClient() }],
  });
  // The shell loads them when the user signs in.
  void TestBed.inject(CapabilitiesService).load();
  const f = TestBed.createComponent(ComponentsPanelComponent);
  const el = f.nativeElement as HTMLElement;
  const text = () => el.textContent?.replace(/\s+/g, ' ') ?? '';
  const shows = (s: string) =>
    vi.waitFor(() => {
      f.detectChanges();
      expect(text()).toContain(s);
    });
  return { f, el, text, shows };
}

const beskar7 = {
  deployment: 'capb7-controller-manager',
  provider: 'infrastructure-beskar7',
  version: 'v0.14.0',
};

describe('ComponentsPanelComponent', () => {
  it('shows a crashing controller with its Pod', async () => {
    const client = new FakeSystemClient();
    client.health = {
      namespaces: [
        {
          namespace: 'capb7-system',
          components: [
            {
              ...beskar7,
              state: ComponentHealth_State.UNAVAILABLE,
              desiredReplicas: 1,
              message: 'Deployment does not have minimum availability.',
              pods: [
                {
                  name: 'capb7-1',
                  phase: 'Running',
                  restarts: 7,
                  waitingReason: 'CrashLoopBackOff',
                  lastTermination: 'OOMKilled (exit code 137)',
                },
              ],
            },
          ],
        },
      ],
    };
    const { text, shows } = setup(client);
    await shows('CrashLoopBackOff');
    await shows('v1beta2');
    for (const s of [
      'Beskar7',
      'Unavailable',
      '0 of 1 available',
      'v0.14.0',
      'minimum availability',
      'OOMKilled (exit code 137)',
      'v1beta2',
    ]) {
      expect(text()).toContain(s);
    }
  });

  it('links to the logs a user may read, and says what the others need', async () => {
    const client = new FakeSystemClient();
    const pods = [{ name: 'p-1', phase: 'Running', ready: true }];
    client.health = {
      namespaces: [
        { namespace: 'capb7-system', components: [{ ...beskar7, pods }] },
        {
          namespace: 'capi-system',
          logsForbidden: true,
          components: [{ deployment: 'capi', pods: [{ name: 'p-2' }] }],
        },
      ],
    };
    const { el, shows } = setup(client);
    await shows('logs role of the Forge chart');
    expect([...el.querySelectorAll('td a')].map((a) => a.getAttribute('href'))).toEqual([
      '/diagnostics/logs?namespace=capb7-system&deployment=capb7-controller-manager&pod=p-1',
    ]);
  });

  it('tells a refused namespace from an empty one', async () => {
    const client = new FakeSystemClient();
    client.health = {
      namespaces: [
        { namespace: 'capb7-system', error: 'deployments.apps is forbidden', forbidden: true },
        { namespace: 'capi-system' },
      ],
    };
    const { text, shows } = setup(client);
    await shows('Namespace capb7-system could not be read completely');
    expect(text()).toContain('No controllers in namespace capi-system');
    expect(text()).toContain('components role of the Forge chart');
  });

  it('does not blame permissions for a timeout', async () => {
    const client = new FakeSystemClient();
    client.health = { namespaces: [{ namespace: 'capi-system', error: 'request timed out' }] };
    const { text, shows } = setup(client);
    await shows('request timed out');
    expect(text()).not.toContain('components role');
  });

  it('keeps the last result when a later read fails, and says so', async () => {
    const client = new FakeSystemClient();
    client.health = {
      namespaces: [
        {
          namespace: 'capb7-system',
          components: [{ ...beskar7, state: ComponentHealth_State.HEALTHY, desiredReplicas: 1 }],
        },
      ],
    };
    const { el, text, shows } = setup(client);
    await shows('Healthy');
    client.failHealth = new Error('gateway gone');
    el.querySelector('button')!.click();
    await shows('What is shown below is the last result.');
    expect(text()).toContain('Healthy');
  });
});

describe('component view', () => {
  it('never shows a Pod that does not serve as ready', () => {
    const pod = (over: object) => podState(create(ComponentPodSchema, over)).label;
    expect(pod({ phase: 'Running', ready: true })).toBe('Ready');
    expect(pod({ phase: 'Running' })).toBe('Not ready');
    expect(pod({ phase: 'Terminating', ready: true })).toBe('Terminating');
    // One container runs, another crashes.
    expect(pod({ phase: 'Running', waitingReason: 'CrashLoopBackOff' })).toBe('CrashLoopBackOff');
    expect(pod({ phase: 'Pending', waitingReason: 'ContainerCreating' })).toBe('ContainerCreating');
    expect(
      podState(create(ComponentPodSchema, { phase: 'Pending', waitingReason: 'PodInitializing' }))
        .tone,
    ).toBe('warning');
    expect(pod({ phase: 'Pending' })).toBe('Pending');
  });

  it('shows a state it does not know as unknown', () => {
    expect(stateView(99 as ComponentHealth_State).tone).toBe('unknown');
  });
});
