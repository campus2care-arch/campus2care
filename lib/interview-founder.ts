/**
 * Founder-equivalent interview accounts.
 *
 * president@campus2care.org and ryan.daves@campus2care.org are always included,
 * so production needs no Vercel env change. INTERVIEW_FOUNDER_EMAILS may add
 * more @campus2care.org addresses; it cannot remove the defaults.
 * Comparison is case-insensitive. No Node or Next imports, so client UI can use this.
 */
const workspaceEmail = /^[a-z0-9._%+-]+@campus2care\.org$/;

/** Primary founder mailbox. Access checks use founderEmails(), not this address alone. */
export const FOUNDER_EMAIL = "president@campus2care.org";

export const DEFAULT_FOUNDER_EMAILS = [
  FOUNDER_EMAIL,
  "ryan.daves@campus2care.org",
] as const;

export function founderEmails(env: Record<string, string | undefined> = process.env): string[] {
  const emails = new Set<string>(DEFAULT_FOUNDER_EMAILS);
  for (const raw of (env.INTERVIEW_FOUNDER_EMAILS ?? "").split(",")) {
    const email = raw.trim().toLowerCase();
    if (workspaceEmail.test(email)) emails.add(email);
  }
  return [...emails];
}

export function isFounderEmail(
  email: string | null | undefined,
  env?: Record<string, string | undefined>,
): boolean {
  if (!email) return false;
  return founderEmails(env).includes(email.trim().toLowerCase());
}

/** Admin role plus a founder-equivalent address. The role is never granted any other way. */
export function isFounderIdentity(
  staff: { role?: string | null; email?: string | null } | null | undefined,
  env?: Record<string, string | undefined>,
): boolean {
  return staff?.role === "admin" && isFounderEmail(staff.email, env);
}

/** Static SQL predicate. Addresses are validated before they are quoted. */
export function founderApprovedBySql(column: string): string {
  if (!/^[a-z_][a-z0-9_.]*$/i.test(column)) throw new Error("invalid_founder_sql_column");
  const list = founderEmails().map((email) => "'" + email + "'").join(",");
  return "lower(" + column + ") IN (" + list + ")";
}
