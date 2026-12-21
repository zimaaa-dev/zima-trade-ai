// Late-bound hooks so extracted lib modules (e.g. trade-recording.ts) can reach
// server-side notification helpers without importing server.ts (no circular imports).
import type { AppNotification, NotificationCategory, NotificationSeverity } from '../types.ts';

export interface EmitAppNotificationParams {
  category: NotificationCategory;
  severity: NotificationSeverity;
  title: string;
  message: string;
  symbol?: string;
  botName?: string;
  pnl?: number;
  isUrgent?: boolean;
}

type EmitAppNotificationFn = (params: EmitAppNotificationParams) => AppNotification;

let emitImpl: EmitAppNotificationFn | null = null;

export function registerEmitAppNotification(fn: EmitAppNotificationFn): void {
  emitImpl = fn;
}

export function emitAppNotificationViaHook(params: EmitAppNotificationParams): AppNotification | null {
  return emitImpl ? emitImpl(params) : null;
}
