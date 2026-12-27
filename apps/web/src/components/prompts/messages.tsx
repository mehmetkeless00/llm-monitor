"use client";

import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { PromptMessage } from "@/server/db/schema";
import { promptParts } from "@/lib/placeholders";
import { Button } from "../ui/button";

export const ROLE_LABELS: Record<PromptMessage["role"], string> = { system: "System", user: "User", assistant: "Assistant" };

/** Prompt text with its variables marked. */
export function PromptMessages({ messages }: { messages: PromptMessage[] }) {
  return (
    <ol aria-label="Messages" className="divide-y rounded-md border">
      {messages.map((message, i) => (
        <li key={i} className="px-3 py-2.5">
          <p className="mb-0.5 text-xs font-medium text-ink-2">{ROLE_LABELS[message.role]}</p>
          <p className="font-mono text-xs leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
            {promptParts(message.content).map((part, n) =>
              part.variable ? (
                <mark key={n} className="rounded-sm bg-accent-soft px-0.5 text-accent">
                  {part.text}
                </mark>
              ) : (
                part.text
              ),
            )}
          </p>
        </li>
      ))}
    </ol>
  );
}

/** Each message has a key of its own, so moving one keeps its text field and focus. */
export type EditableMessage = PromptMessage & { key: string };
let next = 0;
export const editable = (messages: PromptMessage[]): EditableMessage[] => messages.map(({ role, content }) => ({ role, content, key: `m${next++}` }));
export const plainMessages = (messages: EditableMessage[]): PromptMessage[] => messages.map(({ role, content }) => ({ role, content }));

export function MessagesEditor({ messages, onChange, fields }: { messages: EditableMessage[]; onChange: (messages: EditableMessage[]) => void; fields: Record<string, string> }) {
  const patch = (index: number, change: Partial<PromptMessage>) => onChange(messages.map((message, i) => (i === index ? { ...message, ...change } : message)));
  const move = (index: number, by: number) => {
    const list = [...messages];
    const [item] = list.splice(index, 1);
    list.splice(index + by, 0, item!);
    onChange(list);
  };
  return (
    <fieldset className="grid min-w-0 gap-3">
      <legend className="mb-1.5 text-sm font-medium">Messages</legend>
      <p className="-mt-1 text-xs text-ink-2">
        Write variables as <code className="font-mono">{"{{ name }}"}</code>. Your application fills them in.
      </p>
      {messages.map((message, i) => {
        const error = fields[`messages.${i}.content`];
        const errorId = `${message.key}-error`;
        return (
          <div key={message.key} role="group" aria-label={`Message ${i + 1}`} className="rounded-md border border-line-strong bg-surface">
            <div className="flex items-center gap-1 border-b px-2 py-1">
              <select aria-label={`Role of message ${i + 1}`} value={message.role} onChange={(event) => patch(i, { role: event.target.value as PromptMessage["role"] })} className="h-7 rounded-sm bg-surface text-xs font-medium max-sm:text-base">
                {Object.entries(ROLE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <span className="ml-auto flex">
                <Button variant="ghost" size="icon" className="size-7" aria-label={`Move message ${i + 1} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp />
                </Button>
                <Button variant="ghost" size="icon" className="size-7" aria-label={`Move message ${i + 1} down`} disabled={i === messages.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown />
                </Button>
                <Button variant="ghost" size="icon" className="size-7" aria-label={`Remove message ${i + 1}`} disabled={messages.length === 1} onClick={() => onChange(messages.filter((_, n) => n !== i))}>
                  <Trash2 />
                </Button>
              </span>
            </div>
            <textarea
              aria-label={`Text of message ${i + 1}`}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              value={message.content}
              onChange={(event) => patch(i, { content: event.target.value })}
              rows={Math.min(16, Math.max(4, message.content.split("\n").length + 1))}
              className="block w-full resize-y rounded-b-md bg-transparent p-3 font-mono text-xs leading-relaxed -outline-offset-2 max-sm:text-base"
            />
            {error && (
              <p id={errorId} className="px-3 pb-2 text-xs text-danger">
                {error}
              </p>
            )}
          </div>
        );
      })}
      {fields.messages && <p className="text-xs text-danger">{fields.messages}</p>}
      <Button size="sm" className="justify-self-start" onClick={() => onChange([...messages, ...editable([{ role: messages.at(-1)?.role === "user" ? "assistant" : "user", content: "" }])])}>
        <Plus />
        Add message
      </Button>
    </fieldset>
  );
}

