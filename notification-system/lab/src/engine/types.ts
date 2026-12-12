export type Channel = 'push' | 'inbox' | 'email' | 'sms' | 'realtime';
export type Priority = 'P0' | 'P1' | 'P2';
export type DeliveryStatus =
  | 'queued'
  | 'scheduled'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'suppressed'
  | 'dlq';

export const CHANNELS: Channel[] = ['push', 'inbox', 'email', 'sms', 'realtime'];
export const PRIORITIES: Priority[] = ['P0', 'P1', 'P2'];

export interface Preferences {
  /** Per-channel opt-out. A hard opt-out is honoured for every priority. */
  optOut: Record<Channel, boolean>;
  /** Local quiet-hours window, minutes from local midnight. May wrap midnight. */
  quietStartMin: number;
  quietEndMin: number;
  /** Max non-P0 deliveries per rolling day. */
  dailyCap: number;
  sentToday: number;
}

export interface User {
  id: number;
  name: string;
  /** Followers who receive this user's posts (fan-out size). */
  followers: number;
  /** Above the celebrity threshold: posts are fanned out on read, not on write. */
  celebrity: boolean;
  locale: string;
  /** Minutes ahead of UTC, e.g. +330 for IST. Quiet hours are local. */
  tzOffsetMin: number;
  prefs: Preferences;
}

export interface NotificationEvent {
  /** Caller-supplied idempotency key: the same key twice is one notification. */
  idempotencyKey: string;
  title: string;
  body: string;
  channels: Channel[];
  priority: Priority;
  /** Explicit recipients for triggered sends and broadcasts. */
  recipientIds?: number[];
  /** Author for social posts; fan-out (write/read/hybrid) decides the rest. */
  authorId?: number;
  kind: 'triggered' | 'broadcast' | 'post';
}

export interface Delivery {
  /** eventKey|userId|channel — the dedup and ledger key. */
  key: string;
  eventKey: string;
  userId: number;
  channel: Channel;
  priority: Priority;
  status: DeliveryStatus;
  attempts: number;
  /** True once this delivery has reserved a slot against the daily cap. */
  countedTowardCap: boolean;
  /** Sim-clock seconds. */
  enqueuedAt: number;
  nextAttemptAt: number;
  deliveredAt?: number;
  suppressReason?: string;
  history: string[];
}

export interface PipelineConfig {
  maxAttempts: number;
  /** Provider token-bucket refill, tokens per sim second, per channel. */
  providerRatePerSec: Record<Channel, number>;
  providerBurst: Record<Channel, number>;
  /** Random provider failure probability per attempt (0 when healthy). */
  failureRate: number;
  backoffBaseSec: number;
  backoffCapSec: number;
}

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  maxAttempts: 5,
  providerRatePerSec: { push: 200, inbox: 1000, email: 50, sms: 20, realtime: 500 },
  providerBurst: { push: 400, inbox: 2000, email: 100, sms: 40, realtime: 1000 },
  failureRate: 0,
  backoffBaseSec: 1,
  backoffCapSec: 60,
};
