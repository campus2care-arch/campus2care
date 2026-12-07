/** Recheck a pending booking every 2s for the first minute, then every 10s. */
export function pendingBookingPollDelay(completedAttempts: number): number {
  return completedAttempts < 30 ? 2000 : 10000;
}
