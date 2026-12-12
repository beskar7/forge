import { TestBed } from '@angular/core/testing';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';

import { SYSTEM_CLIENT } from '../../core/api';
import {
  GetMetricsResponseSchema,
  MetricSample_Metric as Metric,
} from '../../gen/forge/v1alpha1/system_pb';
import { count, duration, metricGroups } from './metric-view';
import { MetricsPanelComponent } from './metrics-panel.component';

type Response = MessageInitShape<typeof GetMetricsResponseSchema>;

function setup(answer: () => Promise<Response>) {
  const getMetrics = vi.fn(async (req: { window: number }) => {
    expect(req.window).toBeGreaterThan(0);
    return create(GetMetricsResponseSchema, await answer());
  });
  TestBed.configureTestingModule({
    imports: [MetricsPanelComponent],
    providers: [{ provide: SYSTEM_CLIENT, useValue: { getMetrics } }],
  });
  const f = TestBed.createComponent(MetricsPanelComponent);
  const el = f.nativeElement as HTMLElement;
  const text = () => el.textContent?.replace(/\s+/g, ' ') ?? '';
  const shows = (s: string) =>
    vi.waitFor(() => {
      f.detectChanges();
      expect(text()).toContain(s);
    });
  return { f, el, text, shows, getMetrics };
}

const provisioned = { metric: Metric.PROVISIONINGS, group: 'success', value: 3.05 };

describe('MetricsPanelComponent', () => {
  it('shows counts, and what was not recorded', async () => {
    const { text, shows } = setup(async () => ({
      configured: true,
      collecting: true,
      samples: [provisioned, { metric: Metric.PROVISIONING_SECONDS_MEAN, value: 451.2 }],
    }));
    await shows('Succeeded');
    expect(text()).toContain('Mean time to ready8 min');
    expect(text()).toContain('Disk cleaningNone recorded.');
  });

  it('never says that nothing happened when nothing is collected', async () => {
    const { text, shows } = setup(async () => ({ configured: true }));
    await shows('receives no metrics from a Beskar7 controller now');
    expect(text()).toContain('It may not be set up to collect them');
    expect(text()).not.toContain('None recorded');
  });

  it('says when no Prometheus is configured', async () => {
    const { text, shows } = setup(async () => ({}));
    await shows('No Prometheus server is configured');
    expect(text()).not.toContain('receives no metrics');
  });

  it('warns about a short collection and a restart', async () => {
    const { text, shows } = setup(async () => ({
      configured: true,
      collecting: true,
      collectedSince: 1_790_000_000n,
      restarted: true,
    }));
    await shows('for only a part of this period: since');
    expect(text()).toContain('counts may be too low');
  });

  it('names the role when Kubernetes refuses, and drops the earlier numbers', async () => {
    let refuse = false;
    const { el, text, shows } = setup(async () => {
      if (refuse) {
        throw new ConnectError('reading metrics needs get', Code.PermissionDenied);
      }
      return { configured: true, collecting: true, samples: [provisioned] };
    });
    await shows('Succeeded');
    refuse = true;
    el.querySelector('button')!.click();
    await shows('metrics role of the Forge chart');
    expect(text()).not.toContain('Succeeded');
  });

  it('drops the numbers of another period, and a late answer for it', async () => {
    const answers: ((r: Response) => void)[] = [];
    const { f, el, text, shows } = setup(() => new Promise((r) => answers.push(r)));
    f.detectChanges();
    const select = el.querySelector('select')!;
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    select.value = '1';
    select.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[1]({ configured: true, collecting: true, samples: [] });
    await shows('None recorded');
    answers[0]({ configured: true, collecting: true, samples: [provisioned] });
    await new Promise((r) => setTimeout(r));
    await shows('None recorded');
    expect(text()).not.toContain('Succeeded');
  });
});

describe('metric view', () => {
  it('formats estimates', () => {
    expect([0, 0.2, 3.05, 1234.4].map(count)).toEqual(['0', 'fewer than 1', '3', '1,234']);
    expect([42.4, 451, 7200].map(duration)).toEqual(['42 s', '8 min', '2.0 h']);
  });

  it('puts errors next to the reconciliations, and keeps unknown labels', () => {
    const groups = metricGroups(
      create(GetMetricsResponseSchema, {
        samples: [
          { metric: Metric.RECONCILES, group: 'physicalhost', value: 100 },
          { metric: Metric.RECONCILE_ERRORS, group: 'physicalhost', value: 2 },
          { metric: Metric.CLEANINGS, group: 'new_outcome', value: 1 },
        ],
      }),
    );
    expect(groups.map((g) => g.rows)).toEqual([
      [{ label: 'new outcome', value: '1' }],
      [{ label: 'Physical hosts', value: '100, 2 with an error' }],
    ]);
  });
});
