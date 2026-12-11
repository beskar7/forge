import { Routes } from '@angular/router';

export const hostRoutes: Routes = [
  {
    path: '',
    title: 'Physical hosts · Beskar7 Forge',
    loadComponent: () => import('./host-list/host-list.component').then((m) => m.HostListComponent),
  },
  {
    path: 'register',
    title: 'Register a host · Beskar7 Forge',
    data: { breadcrumb: 'Register' },
    loadComponent: () =>
      import('./host-register/host-register.component').then((m) => m.HostRegisterComponent),
  },
  {
    path: ':namespace/:name',
    title: 'Physical host · Beskar7 Forge',
    data: { breadcrumbParam: 'name' },
    loadComponent: () =>
      import('./host-detail/host-detail.component').then((m) => m.HostDetailComponent),
  },
];
