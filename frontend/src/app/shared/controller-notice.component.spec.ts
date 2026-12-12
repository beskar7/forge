import { TestBed } from '@angular/core/testing';

import { SYSTEM_CLIENT } from '../core/api';
import { Capability_State } from '../gen/forge/v1alpha1/system_pb';
import { FakeSystemClient } from '../../testing/system-client';
import { ControllerNoticeComponent } from './controller-notice.component';

describe('ControllerNoticeComponent', () => {
  it('warns when no controller runs, and follows the state while it is shown', async () => {
    vi.useFakeTimers();
    try {
      const client = new FakeSystemClient();
      client.capabilities = [
        {
          id: 'beskar7.controller',
          state: Capability_State.UNAVAILABLE,
          reason: 'The Beskar7 manager is scaled to zero',
        },
      ];
      TestBed.configureTestingModule({
        imports: [ControllerNoticeComponent],
        providers: [{ provide: SYSTEM_CLIENT, useValue: client.asClient() }],
      });
      const f = TestBed.createComponent(ControllerNoticeComponent);
      const el = f.nativeElement as HTMLElement;
      await vi.advanceTimersByTimeAsync(1);
      f.detectChanges();
      expect(el.textContent).toContain('scaled to zero');

      client.capabilities = [{ id: 'beskar7.controller', state: Capability_State.AVAILABLE }];
      await vi.advanceTimersByTimeAsync(60_000);
      f.detectChanges();
      expect(el.textContent?.trim()).toBe('');

      const calls = client.capabilityCalls;
      f.destroy();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(client.capabilityCalls).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});
