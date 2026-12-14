import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import {
  ActivatedRoute,
  NavigationEnd,
  Router,
  RouterLink,
  RouterLinkActive,
  RouterOutlet,
} from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import {
  LucideDynamicIcon,
  LucideBoxes,
  LucideCpu,
  LucideFileCode,
  LucideFileStack,
  LucideLayers,
  LucideServer,
  LucideLayoutDashboard,
  LucideLogOut,
  LucideMoon,
  LucideSun,
  LucideMonitorCog,
  LucideSlidersHorizontal,
  LucideStethoscope,
  LucidePanelLeftClose,
  LucidePanelLeftOpen,
  LucideUserRound,
  LucideUsersRound,
} from '@lucide/angular';

import { ActivityService } from '../core/activity.service';
import { CapabilitiesService } from '../core/capabilities.service';
import { InventoryStore } from '../core/inventory.store';
import { NamespaceService } from '../core/namespace.service';
import { SessionService } from '../core/session.service';
import { ThemeService } from '../core/theme.service';
import { UserManagementService } from '../core/user-management.service';
import { SessionBannerComponent } from './session-banner.component';

interface Crumb {
  label: string;
  url: string;
}

@Component({
  selector: 'app-shell',
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    MatMenuModule,
    MatTooltipModule,
    LucideDynamicIcon,
    SessionBannerComponent,
  ],
  templateUrl: './shell.component.html',
  styleUrl: './shell.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ShellComponent {
  protected readonly session = inject(SessionService);
  protected readonly theme = inject(ThemeService);
  protected readonly ns = inject(NamespaceService);
  protected readonly caps = inject(CapabilitiesService);
  protected readonly inventory = inject(InventoryStore);
  protected readonly users = inject(UserManagementService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  protected readonly icons = {
    Boxes: LucideBoxes,
    Cpu: LucideCpu,
    FileCode: LucideFileCode,
    FileStack: LucideFileStack,
    Layers: LucideLayers,
    Server: LucideServer,
    LayoutDashboard: LucideLayoutDashboard,
    LogOut: LucideLogOut,
    Moon: LucideMoon,
    Sun: LucideSun,
    MonitorCog: LucideMonitorCog,
    SlidersHorizontal: LucideSlidersHorizontal,
    Stethoscope: LucideStethoscope,
    PanelLeftClose: LucidePanelLeftClose,
    PanelLeftOpen: LucidePanelLeftOpen,
    UserRound: LucideUserRound,
    UsersRound: LucideUsersRound,
  };
  protected collapsed = false;

  protected readonly themeIcon = computed(() => {
    switch (this.theme.preference()) {
      case 'light':
        return LucideSun;
      case 'dark':
        return LucideMoon;
      default:
        return LucideMonitorCog;
    }
  });

  protected readonly crumbs = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => this.buildCrumbs()),
    ),
    { initialValue: this.buildCrumbs() },
  );

  constructor() {
    void this.caps.load();
    void this.ns.refresh();
    void this.users.load();
    inject(DestroyRef).onDestroy(inject(ActivityService).start());
  }

  protected toggleSidebar(): void {
    this.collapsed = !this.collapsed;
  }

  protected onNamespace(event: Event): void {
    this.ns.select((event.target as HTMLSelectElement | HTMLInputElement).value.trim());
  }

  protected readonly logoutError = signal<string | null>(null);

  protected async logout(): Promise<void> {
    this.logoutError.set(null);
    let endSession: string | null;
    try {
      endSession = await this.session.logout();
    } catch (err) {
      this.logoutError.set(err instanceof Error ? err.message : String(err));
      return;
    }
    if (endSession) {
      window.location.assign(endSession);
    } else {
      await this.router.navigateByUrl('/login');
    }
  }

  private buildCrumbs(): Crumb[] {
    const out: Crumb[] = [];
    let r: ActivatedRoute | null = this.route.root;
    let url = '';
    // During the first navigation the shell is built before its child
    // routes are activated; their snapshots do not exist yet.
    while (r?.snapshot) {
      const seg = r.snapshot.url.map((s) => s.path).join('/');
      if (seg) {
        url += '/' + seg;
      }
      const label = r.snapshot.data['breadcrumb'] as string | undefined;
      const param = r.snapshot.data['breadcrumbParam'] as string | undefined;
      const text = param ? r.snapshot.paramMap.get(param) : label;
      if (text && (out.length === 0 || out[out.length - 1].label !== text)) {
        out.push({ label: text, url: url || '/' });
      }
      r = r.firstChild;
    }
    return out;
  }
}
