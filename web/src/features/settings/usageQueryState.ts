import type { UsageMonitor } from '../../backend/types.ts';

// The values the host accepts (usage_query.go).
export const usageIntervalOptions = [10, 20, 30, 60];
export const usageGapOptions = [1, 2, 3, 5, 10, 15, 30];

export function usageHostOptions(current: number): number[] {
  return [...new Set([1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, current])].sort((a, b) => a - b);
}

export function usagePaceFast(v: UsageMonitor): boolean {
  return !!v.recommended && (v.intervalMinutes < v.recommended.intervalMinutes || (v.minGapMinutes ?? 0) < Math.min(v.recommended.minGapMinutes, v.intervalMinutes));
}
