import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { SessionService } from './session.service';

/** Sends unauthenticated users to the sign-in page, keeping the target URL. */
export const authGuard: CanActivateFn = (_route, state) => {
  const session = inject(SessionService);
  if (session.authenticated()) {
    return true;
  }
  return inject(Router).createUrlTree(['/login'], { queryParams: { redirect: state.url } });
};
