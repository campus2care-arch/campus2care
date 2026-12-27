import Image from "next/image";
import Link from "next/link";

import { fundraiserIsOn } from "@/lib/fundraiser";
import { approvedSponsors, type Sponsor } from "@/lib/sponsors";

import DuringFundraiser from "./during-fundraiser";
import styles from "./local-sponsors.module.css";

const sponsorEmail =
  "mailto:president@campus2care.org?subject=" +
  encodeURIComponent("Becoming a local sponsor") +
  "&body=" +
  encodeURIComponent(
    "Hi Andrew,\n\nWe would like to support Campus2Care.\n\nBusiness name:\nNeighborhood:\nBest way to reach us:\n",
  );

function SponsorCard({ sponsor }: { sponsor: Sponsor }) {
  const content = (
    <>
      <span className={styles.logo}>
        {sponsor.logo ? (
          <Image src={sponsor.logo} alt="" fill sizes="280px" loading="eager" decoding="sync" className={styles.logoImage} />
        ) : (
          <span aria-hidden="true">{sponsor.name}</span>
        )}
      </span>
      <strong>{sponsor.name}</strong>
      <span className={styles.meta}>
        {[sponsor.neighborhood, sponsor.kind === "supporter" ? "Supporter" : "Sponsor"]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </>
  );

  return sponsor.website ? (
    <a className={`${styles.glass} ${styles.card}`} href={sponsor.website} target="_blank" rel="noopener noreferrer">
      {content}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  ) : (
    <div className={`${styles.glass} ${styles.card}`}>{content}</div>
  );
}

function SponsorWall() {
  const shown = approvedSponsors();

  return (
    <ul className={styles.wall} aria-label="Local sponsors">
      {shown.map((sponsor) => (
        <li key={sponsor.name}>
          <SponsorCard sponsor={sponsor} />
        </li>
      ))}
      <li>
        <a className={`${styles.glass} ${styles.card} ${styles.open}`} href={sponsorEmail}>
          <span className={styles.logo}>
            <span className={styles.plus} aria-hidden="true">+</span>
          </span>
          <strong>Your name here</strong>
          <span className={styles.meta}>
            {shown.length === 0 ? "Be our first local sponsor" : "Join our local sponsors"}
          </span>
        </a>
      </li>
    </ul>
  );
}

function Backdrop() {
  return (
    <div className={styles.backdrop} aria-hidden="true">
      <span className={styles.orbOne} />
      <span className={styles.orbTwo} />
      <span className={styles.orbThree} />
    </div>
  );
}

function NonprofitLine() {
  return (
    <p className={styles.trust}>
      Campus 2 Care is a registered 501(c)(3) nonprofit. EIN 41-5148269.
    </p>
  );
}

/** The home page section. */
export function LocalSponsors() {
  return (
    <section id="sponsors" className={`section-anchor ${styles.stage}`}>
      <Backdrop />
      <div className={styles.inner}>
        <div className={styles.split}>
          <div>
            <p className={styles.eyebrow}>Local sponsors</p>
            <h2 className={styles.title}>Neighbors who help students show up ready.</h2>
            <p className={styles.copy}>
              Brighton and Boston businesses can help pay for student workshops, scrubs and supplies for next semester. We thank them here by name.
            </p>
            <div className={styles.actions}>
              <a className={styles.cta} href={sponsorEmail}>Become a local sponsor</a>
              <Link className={styles.quiet} href="/sponsors">See how it works</Link>
            </div>
            <NonprofitLine />
          </div>
          <SponsorWall />
        </div>
      </div>
    </section>
  );
}

/** The body of the /sponsors page. */
export function SponsorsPageBody() {
  return (
    <div className={`${styles.stage} ${styles.page}`}>
      <Backdrop />
      <div className={styles.inner}>
        <div className={styles.split}>
          <div>
            <p className={styles.eyebrow}>Local sponsors</p>
            <h1 className={styles.title}>Put your name behind the next student.</h1>
            <p className={styles.copy}>
              Campus2Care prepares college students to volunteer in Boston hospitals. Local businesses help make that possible, and we thank them here.
            </p>
            <div className={styles.actions}>
              <a className={styles.cta} href={sponsorEmail}>Become a local sponsor</a>
            </div>
            <NonprofitLine />
          </div>
          <SponsorWall />
        </div>

        <div className={styles.panels}>
          <section className={`${styles.glass} ${styles.panel}`} aria-labelledby="pays-for">
            <h2 id="pays-for">What your support pays for</h2>
            <ul>
              <li>Student workshops</li>
              <li>Scrubs for next semester</li>
              <li>Supplies for next semester</li>
            </ul>
          </section>
          <section className={`${styles.glass} ${styles.panel}`} aria-labelledby="sponsors-get">
            <h2 id="sponsors-get">How we thank you</h2>
            <ul>
              {fundraiserIsOn() && (
                <DuringFundraiser>
                  <li>A thank-you on our live stream, through December 29</li>
                </DuringFundraiser>
              )}
              <li>Your name, logo and neighborhood on this page</li>
              <li>A link to your website</li>
            </ul>
          </section>
          <section className={`${styles.glass} ${styles.panel}`} aria-labelledby="how-to-start">
            <h2 id="how-to-start">How to start</h2>
            <ul>
              <li>Email us with the button above</li>
              <li>Andrew Makar, our founder, writes back</li>
              <li>We show your name only after you say yes</li>
            </ul>
          </section>
        </div>
        <p className={styles.note}>
          Listing a business is a thank-you for its support. It is not an endorsement of its products or services.
        </p>
      </div>
    </div>
  );
}
