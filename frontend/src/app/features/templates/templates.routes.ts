import { Routes } from '@angular/router';

export const templateRoutes: Routes = [
  {
    path: '',
    title: 'Machine templates · Beskar7 Forge',
    loadComponent: () =>
      import('./template-list/template-list.component').then((m) => m.TemplateListComponent),
  },
  {
    path: 'new',
    title: 'Create a machine template · Beskar7 Forge',
    data: { breadcrumb: 'Create' },
    loadComponent: () =>
      import('./template-create/template-create.component').then((m) => m.TemplateCreateComponent),
  },
  {
    path: ':namespace/:name',
    title: 'Machine template · Beskar7 Forge',
    data: { breadcrumbParam: 'name' },
    loadComponent: () =>
      import('./template-detail/template-detail.component').then((m) => m.TemplateDetailComponent),
  },
];
