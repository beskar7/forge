import { inject } from '@angular/core';
import type { CanActivateFn, Routes } from '@angular/router';

import { UserManagementService } from '../../core/user-management.service';

/**
 * Loads what the user may do before the page opens. It never refuses: the
 * page says why a part is unavailable, which a redirect would hide.
 */
export const userManagementStatus: CanActivateFn = async () => {
  await inject(UserManagementService).load();
  return true;
};

export const userRoutes: Routes = [
  {
    path: '',
    title: 'Users · Beskar7 Forge',
    canActivate: [userManagementStatus],
    loadComponent: () => import('./users.component').then((m) => m.UsersComponent),
  },
];
