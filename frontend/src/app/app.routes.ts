import { Routes } from '@angular/router';

import { authGuard } from './core/auth.guard';

export const routes: Routes = [
  {
    path: 'login',
    title: 'Sign in · Beskar7 Forge',
    loadComponent: () => import('./features/login/login.component').then((m) => m.LoginComponent),
  },
  {
    path: '',
    canActivate: [authGuard],
    loadComponent: () => import('./shell/shell.component').then((m) => m.ShellComponent),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'overview' },
      {
        path: 'overview',
        title: 'Overview · Beskar7 Forge',
        data: { breadcrumb: 'Overview' },
        loadComponent: () =>
          import('./features/overview/overview.component').then((m) => m.OverviewComponent),
      },
      {
        path: 'hosts',
        data: { breadcrumb: 'Physical hosts' },
        loadChildren: () => import('./features/hosts/hosts.routes').then((m) => m.hostRoutes),
      },
      {
        path: 'pools',
        data: { breadcrumb: 'Host pools' },
        loadChildren: () => import('./features/pools/pools.routes').then((m) => m.poolRoutes),
      },
      {
        path: 'machines',
        data: { breadcrumb: 'Beskar7 machines' },
        loadChildren: () =>
          import('./features/machines/machines.routes').then((m) => m.machineRoutes),
      },
      {
        path: 'templates',
        data: { breadcrumb: 'Machine templates' },
        loadChildren: () =>
          import('./features/templates/templates.routes').then((m) => m.templateRoutes),
      },
      {
        path: 'clusters',
        data: { breadcrumb: 'Clusters' },
        loadChildren: () =>
          import('./features/clusters/clusters.routes').then((m) => m.clusterRoutes),
      },
      {
        path: 'workspace',
        title: 'YAML workspace · Beskar7 Forge',
        data: { breadcrumb: 'YAML workspace' },
        loadComponent: () =>
          import('./features/workspace/workspace.component').then((m) => m.WorkspaceComponent),
      },
      {
        path: 'diagnostics',
        data: { breadcrumb: 'Diagnostics' },
        children: [
          {
            path: '',
            title: 'Diagnostics · Beskar7 Forge',
            loadComponent: () =>
              import('./features/diagnostics/diagnostics.component').then(
                (m) => m.DiagnosticsComponent,
              ),
          },
          {
            path: 'logs',
            title: 'Controller log · Beskar7 Forge',
            data: { breadcrumb: 'Controller log' },
            loadComponent: () =>
              import('./features/diagnostics/logs/logs.component').then((m) => m.LogsComponent),
          },
        ],
      },
      {
        path: 'configuration',
        title: 'Beskar7 configuration · Beskar7 Forge',
        data: { breadcrumb: 'Configuration' },
        loadComponent: () =>
          import('./features/configuration/configuration.component').then(
            (m) => m.ConfigurationComponent,
          ),
      },
      {
        path: 'users',
        data: { breadcrumb: 'Users' },
        loadChildren: () => import('./features/users/users.routes').then((m) => m.userRoutes),
      },
      {
        path: '**',
        title: 'Not found · Beskar7 Forge',
        loadComponent: () => import('./shell/not-found.component').then((m) => m.NotFoundComponent),
      },
    ],
  },
];
