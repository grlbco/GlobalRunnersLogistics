import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import "../globals.css";

export const metadata: Metadata = {
  title: "Send your documents · Global Runners Logistics",
  robots: { index: false, follow: false },
  icons: { icon: "/icon.png", apple: "/apple-icon.png" },
  referrer: "no-referrer",
};

export const viewport: Viewport = {
  themeColor: "#0a1220",
  colorScheme: "dark",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

/** Root layout for personal document links (/d/<code>): just the upload page, no site chrome. */
export default function DocLinkLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} antialiased`}>
      <body className="min-h-dvh bg-ink text-white">{children}</body>
    </html>
  );
}
