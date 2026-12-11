import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { CapabilitiesService } from '../../core/capabilities.service';

const ID = 'beskar7.hostpools';

/**
 * Says when host pools cannot work on the connected cluster: the kind is not
 * served, or it is served but the Beskar7 controller runs without
 * --enable-host-pools (the gateway reports that as degraded).
 */
@Component({
  selector: 'app-pools-availability',
  template: `
    @if (unavailable()) {
      <div class="b7-alert b7-tone-warning" role="status">
        <div class="b7-alert__title">Host pools are not available</div>
        <div class="b7-alert__body">
          The management cluster reports: {{ reason() }}. Pools need Beskar7 v0.14.0 or later.
        </div>
      </div>
    } @else if (degraded()) {
      <div class="b7-alert b7-tone-warning" role="status">
        <div class="b7-alert__title">No controller acts on host pools</div>
        <div class="b7-alert__body">
          {{ reason() }}. Pools can be created and edited, but their counts and conditions are not
          updated, and deleting a pool does not finish, until the flag is set (Helm value
          <span class="mono">hostPools.enabled</span>, or the kustomize component
          <span class="mono">config/host-pools</span>).
        </div>
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PoolsAvailabilityComponent {
  private readonly caps = inject(CapabilitiesService);
  protected readonly unavailable = computed(() => this.caps.unavailable(ID));
  protected readonly degraded = computed(() => this.caps.degraded(ID));
  protected readonly reason = computed(() => this.caps.reason(ID));
}
