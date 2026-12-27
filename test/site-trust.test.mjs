import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path) => readFile(new URL(`../app/${path}`, import.meta.url), "utf8");

test("pages with the live strip rebuild hourly, so it leaves after the fundraiser", async () => {
  for (const page of ["page.tsx", "sponsors/page.tsx"]) {
    const source = await read(page);
    assert.ok(source.includes("<LiveStrip />"), page);
    assert.ok(source.includes("export const revalidate = 3600;"), page);
  }
});

test("the nonprofit line and EIN sit beside the donate and sponsor buttons", async () => {
  const line = /Campus 2 Care is a registered 501\(c\)\(3\) nonprofit\. EIN 41-5148269\./g;
  assert.equal((await read("donation-journey.tsx")).match(line)?.length, 2);
  assert.equal((await read("local-sponsors.tsx")).match(line)?.length, 1);
});
