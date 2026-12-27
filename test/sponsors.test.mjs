import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";

import { fundraiserIsOn } from "../lib/fundraiser.ts";
import { approvedSponsors, sponsors } from "../lib/sponsors.ts";

test("only approved sponsors are shown", () => {
  const list = [
    { ...sponsors[0], name: "Yes", approved: true },
    { ...sponsors[0], name: "No", approved: false },
  ];
  assert.deepEqual(approvedSponsors(list).map(({ name }) => name), ["Yes"]);
});

test("every sponsor entry is complete enough to show", async () => {
  assert.equal(new Set(sponsors.map(({ name }) => name)).size, sponsors.length);
  for (const sponsor of sponsors) {
    assert.match(sponsor.dateAdded, /^\d{4}-\d{2}-\d{2}$/, sponsor.name);
    if (sponsor.website) assert.match(sponsor.website, /^https:\/\//, sponsor.name);
    if (sponsor.approved) assert.ok(sponsor.kind, `${sponsor.name}: say sponsor or supporter before approving`);
    if (sponsor.logo) await access(new URL(`../public${sponsor.logo}`, import.meta.url));
  }
});

test("pages read sponsors only through the approved filter", async () => {
  const source = await readFile(new URL("../app/local-sponsors.tsx", import.meta.url), "utf8");
  assert.match(source, /import \{ approvedSponsors, type Sponsor \} from "@\/lib\/sponsors"/);
});

test("the fundraiser runs through December 29 in Boston, then ends", () => {
  assert.equal(fundraiserIsOn(Date.parse("2026-12-29T23:59:59-05:00")), true);
  assert.equal(fundraiserIsOn(Date.parse("2026-12-30T00:00:00-05:00")), false);
});
