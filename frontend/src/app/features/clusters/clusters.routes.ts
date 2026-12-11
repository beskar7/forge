import { Routes } from '@angular/router';

export const clusterRoutes: Routes = [
  {
    path: '',
    title: 'Clusters · Beskar7 Forge',
    loadComponent: () =>
      import('./cluster-list/cluster-list.component').then((m) => m.ClusterListComponent),
  },
  {
    path: ':namespace/:name',
    title: 'Cluster · Beskar7 Forge',
    data: { breadcrumbParam: 'name' },
    loadComponent: () =>
      import('./cluster-detail/cluster-detail.component').then((m) => m.ClusterDetailComponent),
  },
];
