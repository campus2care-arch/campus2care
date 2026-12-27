// Local sponsors. To add one: put the logo in public/images/sponsors/ and add an entry below.
// Only entries with `approved: true` ever reach the website.
//
// Before setting `approved: true`, the business must have given its support and agreed to be named.
// `kind`: "sponsor" for money, "supporter" for food, goods or other help.
// Keep it a thank-you: no prices, deals, praise or amounts.
// This repository is public, so no private notes, contacts or gift details here.

export type Sponsor = {
  name: string;
  neighborhood: string | null;
  /** Path under public/, such as "/images/sponsors/name.png". Without one, the name is shown. */
  logo: string | null;
  website: string | null;
  /** YYYY-MM-DD */
  dateAdded: string;
  kind: "sponsor" | "supporter" | null;
  approved: boolean;
};

export const sponsors: Sponsor[] = [
  {
    name: "Circle Tavern",
    neighborhood: "Brighton",
    logo: null,
    website: "https://www.thecircletavern.com",
    dateAdded: "2026-12-27",
    kind: "sponsor",
    approved: true,
  },
  {
    name: "Gyro Theory",
    neighborhood: "Brighton",
    logo: "/images/sponsors/gyro-theory.png",
    website: null,
    dateAdded: "2026-12-27",
    kind: "sponsor",
    approved: true,
  },
  {
    name: "Clifton Medical Center",
    neighborhood: "New Jersey",
    logo: "/images/sponsors/clifton-medical-center.png",
    website: null,
    dateAdded: "2026-12-27",
    kind: "sponsor",
    approved: true,
  },
];

export function approvedSponsors(list: Sponsor[] = sponsors): Sponsor[] {
  return list.filter((sponsor) => sponsor.approved);
}
