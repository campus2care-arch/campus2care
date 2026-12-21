import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { loadInterviewModule } from "./interview-test-loader.mjs";

const auth = loadInterviewModule("interview-auth");
const founder = loadInterviewModule("interview-founder");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const previousFetch = globalThis.fetch;

function jwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sign = createSign("RSA-SHA256");
  sign.update(header + "." + body);
  return header + "." + body + "." + sign.sign(privateKey).toString("base64url");
}

const now = Date.now();
const claims = () => ({
  iss: "https://accounts.google.com",
  aud: "test-client-id", exp: Math.floor(now / 1000) + 600,
  iat: Math.floor(now / 1000) - 10, sub: "example-sub",
  email: "test.ea@campus2care.org", hd: "campus2care.org", email_verified: true,
});

test("Workspace access is an explicit EA/admin allowlist, not the whole organization", () => {
  process.env.INTERVIEW_EA_EMAILS = "test.ea@campus2care.org";
  assert.equal(auth.authorizedRole("TEST.EA@CAMPUS2CARE.ORG"), "ea");
  assert.equal(auth.authorizedRole("president@campus2care.org"), "admin");
  assert.equal(auth.authorizedRole("stranger@campus2care.org"), null);
  assert.equal(auth.authorizedRole("test.ea@gmail.com"), null);
});

test("Ryan Daves is a founder-equivalent admin, not a chapter admin the allowlist can mint", () => {
  const beforeAdmin = process.env.INTERVIEW_ADMIN_EMAILS;
  const beforeFounder = process.env.INTERVIEW_FOUNDER_EMAILS;
  const beforeChapter = process.env.INTERVIEW_CHAPTER_ADMINS;
  try {
    process.env.INTERVIEW_ADMIN_EMAILS = "ryan.daves@campus2care.org";
    process.env.INTERVIEW_CHAPTER_ADMINS = "ryan.daves@campus2care.org=BC";
    delete process.env.INTERVIEW_FOUNDER_EMAILS;
    assert.equal(auth.authorizedRole("RYAN.DAVES@CAMPUS2CARE.ORG"), "admin");
    assert.equal(auth.chapterAdminCampus("ryan.daves@campus2care.org"), null);
    assert.equal(auth.authorizedRole("president@campus2care.org"), "admin");
    assert.deepEqual(founder.founderEmails(), [
      "president@campus2care.org", "ryan.daves@campus2care.org",
    ]);
    process.env.INTERVIEW_FOUNDER_EMAILS = "extra.founder@campus2care.org, not-an-email, outsider@gmail.com";
    assert.deepEqual(founder.founderEmails(), [
      "president@campus2care.org", "ryan.daves@campus2care.org", "extra.founder@campus2care.org",
    ]);
    assert.equal(auth.authorizedRole("extra.founder@campus2care.org"), "admin");
    assert.equal(auth.authorizedRole("outsider@gmail.com"), null);
    process.env.INTERVIEW_AUTH_SECRET = "local-test-only-" + "x".repeat(64);
    const session = auth.makeSession("Ryan.Daves@Campus2Care.org", now);
    assert.deepEqual(auth.validateSession(session, now), {
      email: "ryan.daves@campus2care.org", role: "admin",
    });
    assert.equal(auth.authorizedRole("meghan.kelly@campus2care.org"), null, "chapter registry replaced the default");
    delete process.env.INTERVIEW_CHAPTER_ADMINS;
    assert.equal(auth.authorizedRole("meghan.kelly@campus2care.org"), "chapter_admin");
    assert.equal(auth.chapterAdminCampus("meghan.kelly@campus2care.org"), "BU");
  } finally {
    if (beforeAdmin === undefined) delete process.env.INTERVIEW_ADMIN_EMAILS;
    else process.env.INTERVIEW_ADMIN_EMAILS = beforeAdmin;
    if (beforeFounder === undefined) delete process.env.INTERVIEW_FOUNDER_EMAILS;
    else process.env.INTERVIEW_FOUNDER_EMAILS = beforeFounder;
    if (beforeChapter === undefined) delete process.env.INTERVIEW_CHAPTER_ADMINS;
    else process.env.INTERVIEW_CHAPTER_ADMINS = beforeChapter;
  }
});

test("Signed staff sessions expire and cannot be changed by clients", () => {
  process.env.INTERVIEW_AUTH_SECRET = "local-test-only-" + "x".repeat(64);
  process.env.INTERVIEW_EA_EMAILS = "test.ea@campus2care.org";
  const session = auth.makeSession("test.ea@campus2care.org", now);
  assert.deepEqual(auth.validateSession(session, now), { email: "test.ea@campus2care.org", role: "ea" });
  assert.equal(auth.validateSession(session, now + 9 * 3600 * 1000), null);
  assert.equal(auth.validateSession(session.slice(0,-1) + (session.endsWith("A") ? "B" : "A"), now), null);
  assert.throws(() => auth.makeSession("nobody@campus2care.org"), /not_authorized/);
});

test("A valid Google-signed Workspace ID token is accepted; altered claims are rejected", async () => {
  process.env.INTERVIEW_GOOGLE_CLIENT_ID = "test-client-id";
  process.env.INTERVIEW_EA_EMAILS = "test.ea@campus2care.org";
  globalThis.fetch = async () => new Response(JSON.stringify({
    keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig" }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
  try {
    assert.equal(await auth.verifyGoogleIdToken(jwt(claims()), now), "test.ea@campus2care.org");
    await assert.rejects(auth.verifyGoogleIdToken(jwt({ ...claims(), hd: "gmail.com" }), now), /not_authorized/);
    await assert.rejects(auth.verifyGoogleIdToken(jwt({ ...claims(), email_verified: false }), now), /not_authorized/);
    await assert.rejects(auth.verifyGoogleIdToken(jwt({ ...claims(), aud: "other-client" }), now), /not_authorized/);
    await assert.rejects(auth.verifyGoogleIdToken(jwt({ ...claims(), exp: 1 }), now), /not_authorized/);
    const signed = jwt(claims());
    const changed = signed.slice(0, -5) + "abcde";
    await assert.rejects(auth.verifyGoogleIdToken(changed, now), /invalid_google_token/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
