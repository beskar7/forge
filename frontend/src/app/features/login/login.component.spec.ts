import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { SessionService } from '../../core/session.service';
import { LoginComponent } from './login.component';

async function open(url: string) {
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: 'login', component: LoginComponent }])],
  });
  const session = TestBed.inject(SessionService);
  const login = vi.spyOn(session, 'login').mockImplementation(() => undefined);
  const harness = await RouterTestingHarness.create(url);
  return { harness, login, el: harness.routeNativeElement as HTMLElement };
}

describe('LoginComponent', () => {
  it('signs in with the requested in-app redirect', async () => {
    const { el, login } = await open('/login?redirect=%2Fhosts%2Flab%2Fa');
    el.querySelector<HTMLButtonElement>('button')!.click();
    expect(login).toHaveBeenCalledWith('/hosts/lab/a');
  });

  it.each([
    '//evil.example',
    '/(//evil.example',
    '/\\evil.example',
    'https://evil.example',
    '/login',
  ])('ignores unsafe redirect %s', async (target) => {
    const { el, login } = await open('/login?redirect=' + encodeURIComponent(target));
    el.querySelector<HTMLButtonElement>('button')!.click();
    expect(login).toHaveBeenCalledWith('/');
  });

  describe('local accounts', () => {
    async function openLocal(result: 'ok' | 'refused' | 'unreachable') {
      TestBed.configureTestingModule({
        providers: [
          provideRouter([
            { path: 'login', component: LoginComponent },
            { path: '**', children: [] },
          ]),
        ],
      });
      const session = TestBed.inject(SessionService);
      session.authMode.set('local');
      session.state.set('anonymous');
      const loginLocal = vi.spyOn(session, 'loginLocal').mockResolvedValue(result);
      const harness = await RouterTestingHarness.create('/login?redirect=%2Fhosts');
      const el = harness.routeNativeElement as HTMLElement;
      const form = el.querySelector<HTMLFormElement>('form')!;
      (form.elements.namedItem('username') as HTMLInputElement).value = 'alice';
      (form.elements.namedItem('password') as HTMLInputElement).value = 'correct horse battery';
      return { harness, el, form, loginLocal };
    }

    it('posts credentials and follows the redirect', async () => {
      const { harness, form, loginLocal } = await openLocal('ok');
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await harness.fixture.whenStable();
      expect(loginLocal).toHaveBeenCalledWith('alice', 'correct horse battery');
      expect(TestBed.inject(Router).url).toBe('/hosts');
    });

    it('shows one message for every refusal and clears the password', async () => {
      const { harness, el, form } = await openLocal('refused');
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await harness.fixture.whenStable();
      harness.fixture.detectChanges();
      expect(el.querySelector('[role="alert"]')!.textContent).toContain('Sign-in failed');
      expect((form.elements.namedItem('password') as HTMLInputElement).value).toBe('');
      expect(TestBed.inject(Router).url).toBe('/login?redirect=%2Fhosts');
    });

    it('offers no identity-provider button', async () => {
      const { el } = await openLocal('ok');
      expect(el.querySelectorAll('button').length).toBe(1);
      expect(el.querySelector('button')!.getAttribute('type')).toBe('submit');
    });
  });
});
