import { Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { StaleTab } from './core/stale-tab';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  protected readonly stale = inject(StaleTab);
}
