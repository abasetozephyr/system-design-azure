export function n(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

export function ms(value: number): string {
  if (value >= 1000) return (value / 1000).toFixed(2) + ' s';
  if (value >= 10) return Math.round(value) + ' ms';
  return value.toFixed(1) + ' ms';
}

export function pct(value: number): string {
  return (value * 100).toFixed(1) + '%';
}

export function money(value: number): string {
  return '$' + Math.round(value / 1000) + 'k';
}
