import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router } from '@angular/router';

import { SessionService } from '../core/session.service';

/**
 * Shown inside the shell when the gateway reports that the session ended or
 * cannot be reached. The page stays visible (read-only, possibly stale) so
 * the user does not lose context; signing in again returns to the same URL.
 */
@Component({
  selector: 'app-session-banner',
  templateUrl: './session-banner.component.html',
  styleUrl: './session-banner.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionBannerComponent {
  protected readonly session = inject(SessionService);
  private readonly router = inject(Router);

  protected signIn(): void {
    this.session.login(this.router.url);
  }
}
