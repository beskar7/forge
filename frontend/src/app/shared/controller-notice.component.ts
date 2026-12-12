import { ChangeDetectionStrategy, Component, DestroyRef, inject } from '@angular/core';

import { CapabilitiesService } from '../core/capabilities.service';

const ID = 'beskar7.controller';
const REFRESH_MS = 60_000;

/**
 * Warns when no Beskar7 controller runs: what the page shows is then the last
 * state it recorded, and changes have no effect.
 */
@Component({
  selector: 'app-controller-notice',
  template: `
    <div role="status">
      @if (caps.unavailable(id)) {
        <div class="b7-alert b7-tone-error">
          <div class="b7-alert__body">
            {{ caps.reason(id) }}. Unless another instance runs elsewhere, hosts and machines show
            the last state it recorded, and changes to them have no effect.
          </div>
        </div>
      } @else if (caps.unknown(id)) {
        <div class="b7-alert b7-tone-warning">
          <div class="b7-alert__body">
            Forge could not check whether the Beskar7 controller runs: {{ caps.reason(id) }}. If it
            does not, hosts and machines show an old state and changes have no effect.
          </div>
        </div>
      }
    </div>
  `,
  // The status region stays in the page so that a later notice is announced;
  // while it is empty it takes no room in the page's grid.
  styles: `
    :host:not(:has(.b7-alert)) {
      position: absolute;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ControllerNoticeComponent {
  protected readonly caps = inject(CapabilitiesService);
  protected readonly id = ID;

  constructor() {
    void this.caps.load();
    const timer = setInterval(() => void this.caps.load(), REFRESH_MS);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }
}
