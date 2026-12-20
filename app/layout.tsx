import { SnowEffect } from "@/components/shared/snow-effect";
import { ThemeProvider } from "@/components/shared/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { FontProvider } from "@/contexts/font-context";
import type { Metadata } from "next";
import { Geist, Geist_Mono, Inter, Manrope } from "next/font/google";
import NextToploader from "nextjs-toploader";
import { NuqsAdapter } from "nuqs/adapters/next/app";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const manrope = Manrope({
  variable: "--font-manrope",
  subsets: ["latin"],
});

// Applies the font saved by FontProvider (localStorage "app-font") to <html>
// before the first paint. Same keys and classes as contexts/font-context.tsx.
const FONT_INIT_SCRIPT = `(function(){try{var f=localStorage.getItem('app-font');if(f&&['inter','manrope','system'].indexOf(f)!==-1){var c=document.documentElement.classList;c.remove('font-inter');c.add('font-'+f);}}catch(e){}})();`;

export const metadata: Metadata = {
  title: "Chronexa",
  description: "Chronexa project operations",
  icons: {
    icon: "/favicon.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="font-inter" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} ${inter.variable} ${manrope.variable} antialiased`}
      >
        {/* First child of <body>, like next-themes' theme script: it runs
            while the HTML is parsed, before any content is painted, so there
            is no font flash. It must not be inside <head>: React 19 does not
            reliably hydrate a plain <script> there (Next.js adds its own tags
            to <head>), and re-creating it on the client triggers "Encountered
            a script tag while rendering React component". next/script
            beforeInteractive is not used because in the App Router it defers
            inline code until Next's runtime loads, which would let the
            default font paint first. Changes to <html>'s class are covered
            by suppressHydrationWarning above. */}
        <script
          id="font-init"
          dangerouslySetInnerHTML={{ __html: FONT_INIT_SCRIPT }}
        />
        <NuqsAdapter>
          <ThemeProvider
            attribute="class"
            defaultTheme="system"
            enableSystem
            disableTransitionOnChange
          >
            <FontProvider>
              <NextToploader color="var(--primary)" showSpinner={false} />
              {/* No AuthProvider here: it loads the staff session, and the
                  client portal must not. Staff route groups add it. */}
              {children}
              <SnowEffect />
              <Toaster />
            </FontProvider>
          </ThemeProvider>
        </NuqsAdapter>
      </body>
    </html>
  );
}
