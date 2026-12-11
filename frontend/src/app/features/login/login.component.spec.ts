import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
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

  it.each(['//evil.example', '/\\evil.example', 'https://evil.example', '/login'])(
    'ignores unsafe redirect %s',
    async (target) => {
      const { el, login } = await open('/login?redirect=' + encodeURIComponent(target));
      el.querySelector<HTMLButtonElement>('button')!.click();
      expect(login).toHaveBeenCalledWith('/');
    },
  );
});
