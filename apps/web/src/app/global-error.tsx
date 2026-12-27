"use client";

import "./globals.css";
import { ErrorPage } from "@/components/error-page";

/** Replaces the root layout when that fails, so it brings its own document and no theme. */
export default function GlobalError(props: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>Something went wrong · LLM Monitor</title>
        <main className="mx-auto grid min-h-dvh max-w-md content-center px-5">
          <ErrorPage {...props} />
        </main>
      </body>
    </html>
  );
}
