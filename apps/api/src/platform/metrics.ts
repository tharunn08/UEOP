/** Minimal Prometheus text-format metrics, kept in process memory (plan section 6.7). */
type Labels = Record<string, string>;

const BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

function key(labels: Labels): string {
  return Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, '_')}"`)
    .join(',');
}

export class Metrics {
  private readonly counters = new Map<string, { help: string; values: Map<string, number> }>();
  private readonly histograms = new Map<
    string,
    Map<string, { buckets: number[]; sum: number; count: number }>
  >();
  readonly startedAt = Date.now();

  inc(name: string, help: string, labels: Labels = {}, by = 1): void {
    let counter = this.counters.get(name);
    if (!counter) {
      counter = { help, values: new Map() };
      this.counters.set(name, counter);
    }
    const k = key(labels);
    counter.values.set(k, (counter.values.get(k) ?? 0) + by);
  }

  observe(name: string, labels: Labels, valueMs: number): void {
    let series = this.histograms.get(name);
    if (!series) {
      series = new Map();
      this.histograms.set(name, series);
    }
    const k = key(labels);
    let entry = series.get(k);
    if (!entry) {
      entry = { buckets: BUCKETS_MS.map(() => 0), sum: 0, count: 0 };
      series.set(k, entry);
    }
    BUCKETS_MS.forEach((bound, i) => {
      if (valueMs <= bound) entry.buckets[i]!++;
    });
    entry.sum += valueMs;
    entry.count++;
  }

  render(gauges: Array<{ name: string; help: string; value: number; labels?: Labels }>): string {
    const lines: string[] = [];
    lines.push('# HELP ueop_uptime_seconds Seconds since the process started');
    lines.push('# TYPE ueop_uptime_seconds gauge');
    lines.push(`ueop_uptime_seconds ${Math.round((Date.now() - this.startedAt) / 1000)}`);
    for (const [name, counter] of this.counters) {
      lines.push(`# HELP ${name} ${counter.help}`, `# TYPE ${name} counter`);
      for (const [labels, value] of counter.values)
        lines.push(`${name}${labels ? `{${labels}}` : ''} ${value}`);
    }
    for (const [name, series] of this.histograms) {
      lines.push(`# HELP ${name} Request duration in milliseconds`, `# TYPE ${name} histogram`);
      for (const [labels, entry] of series) {
        const prefix = labels ? `${labels},` : '';
        BUCKETS_MS.forEach((bound, i) =>
          lines.push(`${name}_bucket{${prefix}le="${bound}"} ${entry.buckets[i]}`),
        );
        lines.push(`${name}_bucket{${prefix}le="+Inf"} ${entry.count}`);
        lines.push(`${name}_sum${labels ? `{${labels}}` : ''} ${entry.sum}`);
        lines.push(`${name}_count${labels ? `{${labels}}` : ''} ${entry.count}`);
      }
    }
    const seen = new Set<string>();
    for (const gauge of gauges) {
      if (!seen.has(gauge.name)) {
        lines.push(`# HELP ${gauge.name} ${gauge.help}`, `# TYPE ${gauge.name} gauge`);
        seen.add(gauge.name);
      }
      const labels = gauge.labels ? key(gauge.labels) : '';
      lines.push(`${gauge.name}${labels ? `{${labels}}` : ''} ${gauge.value}`);
    }
    return lines.join('\n') + '\n';
  }
}
