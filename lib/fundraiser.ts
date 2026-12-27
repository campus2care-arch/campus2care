// The five-day live stream. Everything about it hides itself once it ends.
export const fundraiser = {
  endsAt: Date.parse("2026-12-30T00:00:00-05:00"),
  streamUrl: "https://www.youtube.com/@Campus2Care/live",
  goFundMeUrl: "https://www.gofundme.com/f/you-fund-the-mile-i-walk-it-live",
};

export function fundraiserIsOn(now: number = Date.now()): boolean {
  return now < fundraiser.endsAt;
}
