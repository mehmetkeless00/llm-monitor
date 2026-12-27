"use client";

import { useEffect, useRef } from "react";
import { Button } from "./ui/button";

const digest = (error: unknown) => (typeof error === "object" && error && "digest" in error ? String(error.digest) : undefined);

/** Says what to do next. The cause is in the server log, found by its reference. */
export function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const reference = digest(error);
  return (
    <div role="alert" className="max-w-prose">
      <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">
        This page could not be loaded
      </h1>
      <p className="mt-1 mb-4 text-ink-2">
        Try again. If it keeps failing, check that the database is running and look in the server log
        {reference && (
          <>
            {" "}
            for <code className="font-mono text-xs">{reference}</code>
          </>
        )}
        .
      </p>
      <Button variant="primary" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
