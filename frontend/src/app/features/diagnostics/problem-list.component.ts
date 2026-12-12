import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AgePipe } from '../../shared/age.pipe';
import { StatusPlateComponent } from '../../shared/status-plate.component';
import type { Tone } from '../../shared/tone';
import type { Problem, Severity } from './problems';

const LABEL: Record<Severity, string> = { error: 'Error', warning: 'Warning', info: 'Note' };
const TONE: Record<Severity, Tone> = { error: 'error', warning: 'warning', info: 'idle' };

@Component({
  selector: 'app-problem-list',
  imports: [AgePipe, DatePipe, RouterLink, StatusPlateComponent],
  template: `
    <ul>
      @for (p of problems(); track p.key) {
        <li class="b7-card">
          <div class="head">
            <app-status-plate [label]="label[p.severity]" [tone]="tone[p.severity]" />
            <strong class="b7-mono">{{ p.reason }}</strong>
            <span>
              {{ p.kind }}
              @if (p.link.length) {
                <a class="b7-link b7-mono" [routerLink]="p.link">{{ p.namespace }}/{{ p.name }}</a>
              } @else {
                <span class="b7-mono">{{ p.namespace }}/{{ p.name }}</span>
              }
            </span>
            @if (p.since) {
              <span class="dim" [title]="p.since | date: 'medium'"
                >{{ p.reason === 'DeletionPending' ? 'Deleting for' : 'Not ready for' }}
                {{ p.since | age }}</span
              >
            }
          </div>
          @if (p.message) {
            <p class="message">{{ p.message }}</p>
          }
          @if (p.advice) {
            <p class="dim">{{ p.advice }}</p>
          }
        </li>
      }
    </ul>
  `,
  styles: `
    ul {
      display: grid;
      gap: var(--space-12);
      margin: 0;
      padding: 0;
      list-style: none;
    }
    li {
      display: grid;
      gap: var(--space-8);
      padding: var(--space-16);
    }
    .head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: var(--space-8) var(--space-12);
    }
    p {
      margin: 0;
      max-width: 80ch;
      overflow-wrap: anywhere;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProblemListComponent {
  readonly problems = input.required<Problem[]>();
  protected readonly label = LABEL;
  protected readonly tone = TONE;
}
