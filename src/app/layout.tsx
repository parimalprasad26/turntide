import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import { Suspense } from "react";
import { getCurrentUser } from "@/lib/auth";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Turntide",
  description: "Listen to Spotify in sync with your friends.",
  applicationName: "Turntide",
  // iPhone "Add to Home Screen": full-screen, dark status bar.
  appleWebApp: { capable: true, title: "Turntide", statusBarStyle: "black-translucent" },
};

export const viewport: Viewport = {
  themeColor: "#0b0b0f",
  colorScheme: "dark",
  viewportFit: "cover",
};

async function UserMenu() {
  const user = await getCurrentUser();
  if (!user) return null;
  return (
    <div className="flex min-w-0 items-center gap-3 text-sm">
      <span className="max-w-[40vw] truncate text-muted" data-testid="current-user">
        {user.displayName}
      </span>
      <form action="/auth/logout" method="post">
        <button className="text-muted underline-offset-4 hover:text-foreground hover:underline">Log out</button>
      </form>
    </div>
  );
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col font-sans">
        <header className="mx-auto flex w-full max-w-2xl items-center justify-between gap-4 px-4 pb-4 pt-[max(1rem,env(safe-area-inset-top))]">
          <Link href="/" className="font-semibold tracking-tight">
            <span className="text-accent">●</span> Turntide
          </Link>
          <Suspense fallback={null}>
            <UserMenu />
          </Suspense>
        </header>
        <main className="mx-auto w-full max-w-2xl flex-1 px-4 pb-16">{children}</main>
        <footer className="mx-auto w-full max-w-2xl px-4 pb-8 text-xs text-muted">
          Turntide uses the Spotify Web API but isn&apos;t affiliated with or endorsed by Spotify. Spotify is a trademark of
          Spotify AB.
        </footer>
      </body>
    </html>
  );
}
