import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';

import { SessionService } from '../../core/session.service';
import { ThemeService } from '../../core/theme.service';

/**
 * Sign-in landing page. Authentication happens at the gateway (OIDC with
 * PKCE); this page only starts the redirect and explains failures.
 */
@Component({
  selector: 'app-login',
  templateUrl: './login.component.html',
  styleUrl: './login.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LoginComponent {
  protected readonly session = inject(SessionService);
  protected readonly theme = inject(ThemeService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  private readonly redirect = toSignal(
    this.route.queryParamMap.pipe(map((q) => q.get('redirect') ?? '/')),
    {
      initialValue: '/',
    },
  );

  /** Only same-app paths are followed; anything else goes to the overview. */
  protected readonly target = computed(() => {
    const r = this.redirect();
    return r.startsWith('/') &&
      !r.startsWith('//') &&
      !r.startsWith('/\\') &&
      !r.startsWith('/login')
      ? r
      : '/';
  });

  constructor() {
    if (this.session.authenticated()) {
      void this.router.navigateByUrl(this.target());
    }
  }

  protected signIn(): void {
    this.session.login(this.target());
  }

  protected async retry(): Promise<void> {
    await this.session.load();
    if (this.session.authenticated()) {
      await this.router.navigateByUrl(this.target());
    }
  }
}
