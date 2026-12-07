export interface HeaderInput {
  tenantRate: number;
  keyRate: number;
  remainingTenant: number;
  remainingKey: number;
  resetSec: number;
  deny: boolean;
  retryAfterMs: number;
  policyGeneration: string;
}

/**
 * The headers a hop emits. Two rules are deliberate and are the ones clients
 * notice: a deny carries both RateLimit and Retry-After, and Retry-After is
 * never below 1 second, even when the real wait is 40 ms.
 */
export function decisionHeaders(input: HeaderInput): string[] {
  const remainingKey = Math.max(0, Math.floor(input.remainingKey));
  const remainingTenant = Math.max(0, Math.floor(input.remainingTenant));
  const lines = [
    `RateLimit-Policy: "tenant_rate";q=${Math.round(input.tenantRate)};w=1, "key_rate";q=${Math.round(input.keyRate)};w=1`,
    `RateLimit: "limit=${Math.round(input.keyRate)}, remaining=${remainingKey}, reset=${input.resetSec}"`,
    `X-RateLimit-Limit: ${Math.round(input.keyRate)}`,
    `X-RateLimit-Remaining: ${remainingKey}`,
    `X-RateLimit-Reset: ${input.resetSec}`,
    `X-Tenant-Remaining: ${remainingTenant}`,
    `X-Policy-Generation: ${input.policyGeneration}`,
  ];
  if (input.deny) {
    lines.push(`Retry-After: ${Math.max(1, Math.ceil(input.retryAfterMs / 1000))}`);
  }
  return lines;
}

/** A WAF block answers before any origin work, and says nothing about limits. */
export function wafHeaders(): string[] {
  return ['X-Azure-Ref: 0a1b2c3d4e5f', 'X-Cache: CONFIG_NOCACHE', 'Content-Type: text/html'];
}

export function gatewayHeaders(planRps: number, remaining: number, retryAfterMs: number): string[] {
  return [
    `RateLimit-Policy: "gateway_plan";q=${Math.round(planRps)};w=1`,
    `RateLimit: "limit=${Math.round(planRps)}, remaining=${Math.max(0, Math.floor(remaining))}, reset=1"`,
    `Retry-After: ${Math.max(1, Math.ceil(retryAfterMs / 1000))}`,
    'Content-Type: application/problem+json',
  ];
}
