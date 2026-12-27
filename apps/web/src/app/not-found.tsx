import type { Metadata } from "next";
import Link from "next/link";
import { Wordmark } from "@/components/brand";
import { buttonStyles } from "@/components/ui/button";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-sm flex-col px-5 py-8">
      <header>
        <Link href="/" className="inline-block rounded-sm">
          <Wordmark />
        </Link>
      </header>
      <main className="my-auto py-12">
        <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
        <p className="mt-2 mb-5 text-ink-2">Nothing is at this address.</p>
        <Link href="/overview" className={buttonStyles({ variant: "primary" })}>
          Open the overview
        </Link>
      </main>
    </div>
  );
}
