const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function fmtInt(value: number): string {
  return int.format(Math.round(value));
}

export function fmtCompact(value: number): string {
  if (!Number.isFinite(value)) return '∞';
  const magnitude = Math.abs(value);
  if (magnitude >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (magnitude >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (magnitude >= 10_000) return `${(value / 1_000).toFixed(0)}k`;
  if (magnitude >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return int.format(Math.round(value));
}

export function fmtPrice(ticks: number, tickSize: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return '—';
  return `$${((ticks * tickSize) / 100).toFixed(2)}`;
}

export function fmtPriceShort(ticks: number, tickSize: number): string {
  if (!Number.isFinite(ticks) || ticks <= 0) return '—';
  return ((ticks * tickSize) / 100).toFixed(2);
}

export function fmtPct(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

export function fmtUs(value: number): string {
  if (value < 1) return `${(value * 1000).toFixed(0)} ns`;
  if (value < 1000) return `${value.toFixed(value < 10 ? 2 : 1)} µs`;
  return `${(value / 1000).toFixed(2)} ms`;
}

export function fmtNs(value: number): string {
  return fmtUs(value / 1000);
}

export function fmtSigned(value: number, digits = 1): string {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}`;
}
