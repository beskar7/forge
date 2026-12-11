import { Routes } from '@angular/router';

export const machineRoutes: Routes = [
  {
    path: '',
    title: 'Beskar7 machines · Beskar7 Forge',
    loadComponent: () =>
      import('./machine-list/machine-list.component').then((m) => m.MachineListComponent),
  },
  {
    path: ':namespace/:name',
    title: 'Beskar7 machine · Beskar7 Forge',
    data: { breadcrumbParam: 'name' },
    loadComponent: () =>
      import('./machine-detail/machine-detail.component').then((m) => m.MachineDetailComponent),
  },
];
