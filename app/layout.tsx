import type { ReactNode } from "react";
import { SiteFooter } from "./site-footer";

export const metadata = { title: "Field Report", description: "Monthly cEDH meta reports for Discord servers" };

// Every page ends with the shared footer, which carries the unofficial fan content notice.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", maxWidth: 680, margin: "2rem auto", padding: "0 16px", lineHeight: 1.5 }}>
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
