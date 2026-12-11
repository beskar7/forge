import { Routes } from '@angular/router';

export const clusterRoutes: Routes = [
  {
    path: '',
    title: 'Clusters · Beskar7 Forge',
    loadComponent: () =>
      import('./cluster-list/cluster-list.component').then((m) => m.ClusterListComponent),
  },
  {
    path: 'provision',
    title: 'Provision a node · Beskar7 Forge',
    data: { breadcrumb: 'Provision a node' },
    loadComponent: () =>
      import('./provision/provision.component').then((m) => m.ProvisionComponent),
  },
  {
    path: ':namespace/:name',
    title: 'Cluster · Beskar7 Forge',
    data: { breadcrumbParam: 'name' },
    loadComponent: () =>
      import('./cluster-detail/cluster-detail.component').then((m) => m.ClusterDetailComponent),
  },
];
