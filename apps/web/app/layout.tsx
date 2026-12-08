import type { Metadata } from "next";
import type { ReactNode } from "react";

// Every page is served by apps/server now; this app is left only with the
// /favicon.ico route until it is removed in P6.
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
