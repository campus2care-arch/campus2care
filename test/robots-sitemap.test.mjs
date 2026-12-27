import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const robots = await readFile(new URL("../app/robots.ts", import.meta.url), "utf8");
const sitemap = await readFile(new URL("../app/sitemap.ts", import.meta.url), "utf8");

test("robots allows public pages and blocks API and interview routes", () => {
  assert.ok(robots.includes('allow: "/"'));
  assert.ok(robots.includes('disallow: ["/api/", "/interview"]'));
  assert.ok(robots.includes('sitemap: "https://www.campus2care.org/sitemap.xml"'));
});

test("sitemap lists only the public indexable pages", () => {
  const urls = [...sitemap.matchAll(/url: "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(urls, ["https://www.campus2care.org/", "https://www.campus2care.org/application", "https://www.campus2care.org/sponsors"]);
});
