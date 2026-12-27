import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";

import logo from "../../public/images/C2C-logo.png";
import LiveStrip from "../live-strip";
import { SponsorsPageBody } from "../local-sponsors";

// Rebuild hourly so the live strip leaves after the fundraiser.
export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Local Sponsors | Campus2Care",
  description:
    "Brighton and Boston businesses help pay for Campus2Care student workshops, scrubs and supplies. See how to become a local sponsor.",
  alternates: { canonical: "/sponsors" },
};

export default function SponsorsPage() {
  return (
    <div className="flex min-h-screen flex-col bg-[#151515]">
      <LiveStrip />
      <header className="border-b border-black/10 bg-[#f7f7f4] text-[#181818]">
        <div className="mx-auto flex h-20 max-w-[1440px] items-center justify-between gap-4 px-5 sm:px-8 lg:px-12">
          <Link href="/" className="flex items-center gap-3" aria-label="Campus2Care home">
            <Image src={logo} alt="" sizes="40px" className="h-10 w-10 rounded-full object-cover" priority />
            <span className="text-[1.05rem] font-extrabold tracking-[-0.02em]">Campus2Care</span>
          </Link>
          <nav className="flex items-center gap-5 text-sm font-semibold" aria-label="Primary navigation">
            <Link className="nav-link hidden sm:block" href="/#about">About</Link>
            <Link className="button button-primary" href="/#donate">Donate</Link>
          </nav>
        </div>
      </header>
      <main className="flex flex-1 flex-col">
        <SponsorsPageBody />
      </main>
      <footer className="border-t border-white/10 bg-[#151515] text-white">
        <div className="mx-auto flex max-w-[1440px] flex-col gap-4 px-5 py-8 text-sm sm:flex-row sm:justify-between sm:px-8 lg:px-12">
          <p className="max-w-[64ch] leading-6 text-white/70">
            Campus2Care is the public name of Campus 2 Care, a registered 501(c)(3) nonprofit organization. EIN 41-5148269.
          </p>
          <div className="flex gap-6 font-bold">
            <Link href="/">Home</Link>
            <a href="mailto:president@campus2care.org">Contact</a>
          </div>
        </div>
      </footer>
    </div>
  );
}
