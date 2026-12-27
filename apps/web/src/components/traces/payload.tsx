"use client";

import { useState } from "react";
import type { Json } from "@/server/db/schema";
import { asChat } from "@/lib/chat";
import { cn } from "@/lib/cn";
import { jsonText } from "@/lib/format";
import { CodeBlock } from "../ui/code";
import { CopyButton } from "../ui/copy-button";

const ROLES: Record<string, string> = { system: "System", user: "User", assistant: "Assistant", tool: "Tool", developer: "Developer" };

/** What was sent or received. All of it is text from outside, so it is only ever rendered as text. */
export function Payload({ title, value }: { title: string; value: Json }) {
  const [raw, setRaw] = useState(false);
  const chat = asChat(value);
  const plain = typeof value === "string";
  const json = jsonText(value, 2);
  return (
    <section aria-label={title}>
      <div className="mb-1.5 flex items-center gap-3">
        <h3 className="text-sm font-semibold">{title}</h3>
        {(chat || plain) && (
          <button type="button" aria-pressed={raw} onClick={() => setRaw(!raw)} className="rounded-sm text-xs text-ink-2 underline-offset-4 hover:text-ink hover:underline">
            {raw ? "Show as text" : "Show JSON"}
          </button>
        )}
        {(chat || plain) && !raw && <CopyButton text={plain ? value : json} label={`Copy ${title.toLowerCase()}`} className="ml-auto" />}
      </div>
      {raw || (!chat && !plain) ? (
        <CodeBlock code={plain ? JSON.stringify(value) : json} label={`${title}, JSON`} wrap />
      ) : chat ? (
        <ol className="max-h-[32rem] overflow-y-auto rounded-md border" tabIndex={0} aria-label={`${title}, messages`}>
          {chat.map((message, i) => (
            <li key={i} className={cn("border-b px-3 py-2.5 last:border-b-0", message.role === "assistant" && "bg-sunken")}>
              <p className="mb-0.5 text-xs font-medium text-ink-2">{ROLES[message.role] ?? message.role}</p>
              {message.text && <p className="break-words whitespace-pre-wrap">{message.text}</p>}
              {message.extra !== null && <pre className="mt-1 font-mono text-xs break-words whitespace-pre-wrap text-ink-2">{jsonText(message.extra, 2)}</pre>}
            </li>
          ))}
        </ol>
      ) : (
        <div tabIndex={0} role="region" aria-label={`${title}, text`} className="max-h-[32rem] overflow-y-auto rounded-md border px-3 py-2.5 break-words whitespace-pre-wrap">
          {String(value)}
        </div>
      )}
    </section>
  );
}
