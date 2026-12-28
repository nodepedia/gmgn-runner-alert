/** Badge gabungan Runner <-> Cluster #5 memakai timestamp SQLite yang sudah ada. */
export const CROSS_SIGNAL_WINDOW_MS = 4 * 60 * 60_000;

export type CrossSignal = "c5" | "runner";

/** Runner dapat badge +C5 bila cluster_alert_cooldown terakhir <= 4 jam. */
export function recentClusterCrossSignal(
  lastClusterAlertAtMs: number | undefined,
  nowMs: number,
): "c5" | undefined {
  if (
    lastClusterAlertAtMs === undefined ||
    !Number.isFinite(lastClusterAlertAtMs) ||
    lastClusterAlertAtMs <= 0 ||
    !Number.isFinite(nowMs)
  ) {
    return undefined;
  }
  return nowMs - lastClusterAlertAtMs <= CROSS_SIGNAL_WINDOW_MS ? "c5" : undefined;
}

/**
 * Cluster #5 dapat badge +RUNNER bila token_state pernah alert (alert_count > 0)
 * dan last_alert (detik) masih dalam 4 jam. Warmup alert_count = 0 tidak dihitung.
 */
export function recentRunnerCrossSignal(
  state: { alert_count?: number; last_alert?: number } | undefined,
  nowMs: number,
): "runner" | undefined {
  if (!state || !(Number(state.alert_count) > 0) || !Number.isFinite(nowMs)) {
    return undefined;
  }
  const lastAlertMs = Number(state.last_alert) * 1000;
  if (!Number.isFinite(lastAlertMs) || lastAlertMs <= 0) return undefined;
  return nowMs - lastAlertMs <= CROSS_SIGNAL_WINDOW_MS ? "runner" : undefined;
}
