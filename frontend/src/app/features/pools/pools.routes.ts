import { Routes } from '@angular/router';

export const poolRoutes: Routes = [
  {
    path: '',
    title: 'Host pools · Beskar7 Forge',
    loadComponent: () => import('./pool-list/pool-list.component').then((m) => m.PoolListComponent),
  },
  {
    path: 'new',
    title: 'Create a host pool · Beskar7 Forge',
    data: { breadcrumb: 'Create' },
    loadComponent: () =>
      import('./pool-create/pool-create.component').then((m) => m.PoolCreateComponent),
  },
  {
    path: ':name',
    title: 'Host pool · Beskar7 Forge',
    data: { breadcrumbParam: 'name' },
    loadComponent: () =>
      import('./pool-detail/pool-detail.component').then((m) => m.PoolDetailComponent),
  },
];
