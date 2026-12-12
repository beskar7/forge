import {
  type GetMetricsResponse,
  type MetricSample,
  MetricSample_Metric as Metric,
} from '../../gen/forge/v1alpha1/system_pb';

export interface MetricRow {
  label: string;
  value: string;
}

export interface MetricGroup {
  title: string;
  hint?: string;
  rows: MetricRow[];
}

const OUTCOMES: Readonly<Record<string, string>> = {
  success: 'Succeeded',
  failed: 'Failed',
  error: 'Error',
  no_hosts: 'No suitable host available',
  conflict: 'Another machine was faster',
  cleaned: 'Cleaned',
  timed_out: 'Timed out',
  skipped: 'Skipped',
  power_on: 'Power on',
  power_off: 'Power off',
  power_reset: 'Reset',
  physicalhost: 'Physical hosts',
  physicalhostpool: 'Host pools',
  beskar7machine: 'Beskar7 machines',
  'beskar7machine-nodeproviderid': 'Node linking',
  beskar7cluster: 'Beskar7 clusters',
};

function label(s: string): string {
  return OUTCOMES[s] ?? (s.replace(/_/g, ' ') || 'Unknown');
}

/** Prometheus estimates counts, so they come with fractions. */
export function count(v: number): string {
  return v > 0 && v < 0.5 ? 'fewer than 1' : Math.round(v).toLocaleString('en');
}

export function duration(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 120) {
    return `${s} s`;
  }
  const m = Math.round(s / 60);
  return m < 120 ? `${m} min` : `${(s / 3600).toFixed(1)} h`;
}

/**
 * Groups the samples for display. A group without samples says that nothing
 * was recorded, but only while Prometheus collects the metrics: otherwise
 * nothing is known, and the group is left out.
 */
export function metricGroups(r: GetMetricsResponse): MetricGroup[] {
  const of = (m: Metric) => r.samples.filter((s) => s.metric === m);
  const counts = (m: Metric, name = (s: MetricSample) => label(s.group)): MetricRow[] =>
    of(m)
      .map((s) => ({ label: name(s), value: count(s.value) }))
      .sort((a, b) => a.label.localeCompare(b.label));

  const errors = new Map(of(Metric.RECONCILE_ERRORS).map((s) => [s.group, s.value]));
  const groups: MetricGroup[] = [
    {
      title: 'Provisioning',
      hint: 'Machines whose host became ready, or that failed for good.',
      rows: [
        ...counts(Metric.PROVISIONINGS),
        ...of(Metric.PROVISIONING_SECONDS_MEAN).map((s) => ({
          label: 'Mean time to ready',
          value: duration(s.value),
        })),
      ],
    },
    {
      title: 'Claims without a host',
      hint: 'A waiting machine tries again and again, and each attempt counts. Machines that wait for a host pool to become available are not included.',
      rows: counts(Metric.UNMET_CLAIMS),
    },
    { title: 'Disk cleaning', rows: counts(Metric.CLEANINGS) },
    { title: 'BMC connections', rows: counts(Metric.BMC_CONNECTIONS) },
    {
      title: 'Power operations',
      rows: counts(
        Metric.POWER_OPERATIONS,
        (s) => `${label(s.group)}, ${label(s.outcome).toLowerCase()}`,
      ),
    },
    {
      title: 'Image digests not resolved',
      hint: 'Failed attempts to read a checksum file.',
      rows: counts(Metric.DIGEST_FAILURES),
    },
    {
      title: 'Reconciliations',
      hint: 'How often each controller worked on an object.',
      rows: of(Metric.RECONCILES)
        .map((s) => {
          const failed = errors.get(s.group) ?? 0;
          return {
            label: label(s.group),
            value: count(s.value) + (failed > 0 ? `, ${count(failed)} with an error` : ''),
          };
        })
        .sort((a, b) => a.label.localeCompare(b.label)),
    },
  ];
  return r.collecting ? groups : groups.filter((g) => g.rows.length);
}
