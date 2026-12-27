"use client";

import { ErrorPage } from "@/components/error-page";

export default function RootError(props: { error: unknown; retry: () => void }) {
  return (
    <main className="mx-auto grid min-h-dvh max-w-md content-center px-5">
      <ErrorPage {...props} />
    </main>
  );
}
