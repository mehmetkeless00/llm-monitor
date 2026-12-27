"use client";

import { useId, useState } from "react";
import { cn } from "@/lib/cn";
import { CopyButton } from "./copy-button";

/** Code or raw data. Scrolls inside its own box and can be reached by keyboard. */
export function CodeBlock({ code, label, wrap, className }: { code: string; label: string; wrap?: boolean; className?: string }) {
  return (
    <div className="relative min-w-0 rounded-md border bg-sunken">
      <pre
        role="region"
        aria-label={label}
        tabIndex={0}
        className={cn("max-h-[28rem] overflow-auto p-3 pr-11 font-mono text-xs leading-relaxed", wrap && "break-words whitespace-pre-wrap", className)}
      >
        {code}
      </pre>
      <CopyButton text={code} label={`Copy ${label.charAt(0).toLowerCase()}${label.slice(1)}`} className="absolute top-1.5 right-1.5 bg-sunken" />
    </div>
  );
}

export type Snippet = { id: string; label: string; code: string };

/** The same example in several languages. */
export function CodeTabs({ snippets, label }: { snippets: Snippet[]; label: string }) {
  const id = useId();
  const [active, setActive] = useState(snippets[0]!.id);
  const current = snippets.find((snippet) => snippet.id === active) ?? snippets[0]!;
  const move = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = snippets[(snippets.indexOf(current) + step + snippets.length) % snippets.length]!;
    setActive(next.id);
    document.getElementById(`${id}-${next.id}`)?.focus();
  };
  return (
    <div className="min-w-0">
      <div role="tablist" aria-label={label} className="mb-2 flex gap-4" onKeyDown={move}>
        {snippets.map((snippet) => (
          <button
            key={snippet.id}
            type="button"
            role="tab"
            id={`${id}-${snippet.id}`}
            aria-selected={snippet === current}
            aria-controls={`${id}-panel`}
            tabIndex={snippet === current ? 0 : -1}
            onClick={() => setActive(snippet.id)}
            className={cn("border-b-2 border-transparent py-1 text-sm text-ink-2 hover:text-ink", snippet === current && "border-accent font-medium text-ink")}
          >
            {snippet.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${current.id}`}>
        <CodeBlock code={current.code} label={`${label}, ${current.label}`} />
      </div>
    </div>
  );
}
