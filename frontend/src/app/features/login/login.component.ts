import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';

import { SessionService } from '../../core/session.service';
import { ThemeService } from '../../core/theme.service';

/**
 * Sign-in page. With OIDC, authentication happens at the identity provider
 * and this page only starts the redirect. With local accounts (ADR-0011) it
 * posts the username and password to the gateway once; the password is not
 * kept after the attempt.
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

  protected readonly submitting = signal(false);
  protected readonly localError = signal<string | null>(null);

  protected signIn(): void {
    this.session.login(this.target());
  }

  protected async signInLocal(event: Event): Promise<void> {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const username = (form.elements.namedItem('username') as HTMLInputElement).value.trim();
    const passwordField = form.elements.namedItem('password') as HTMLInputElement;
    const password = passwordField.value;
    if (!username || !password || this.submitting()) {
      return;
    }
    this.submitting.set(true);
    this.localError.set(null);
    const result = await this.session.loginLocal(username, password);
    passwordField.value = '';
    this.submitting.set(false);
    if (result === 'ok') {
      await this.router.navigateByUrl(this.target());
      return;
    }
    const messages: Record<Exclude<typeof result, 'ok'>, string> = {
      refused:
        'Sign-in failed. Check your username and password. After repeated failures, sign-in is paused for a while.',
      forbidden:
        'The gateway refused this sign-in request. The address in your browser may not match the console URL configured for Forge; contact your administrator.',
      unreachable: 'Forge cannot reach its gateway. Try again.',
    };
    this.localError.set(messages[result]);
    passwordField.focus();
  }

  protected async retry(): Promise<void> {
    await this.session.load();
    if (this.session.authenticated()) {
      await this.router.navigateByUrl(this.target());
    }
  }
}
