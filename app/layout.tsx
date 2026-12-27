import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://www.campus2care.org"),
  title: "Campus2Care | Hospital Volunteer Pathways for Students",
  description:
    "Campus2Care helps students prepare for and navigate hospital volunteer pathways through mentorship, workshops, and cohort support.",
  applicationName: "Campus2Care",
  icons: {
    icon: "/images/C2C-icon.png",
    apple: "/images/C2C-icon.png",
  },
  // The picture comes from opengraph-image.tsx.
  openGraph: { type: "website", siteName: "Campus2Care", locale: "en_US" },
  twitter: { card: "summary_large_image" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
