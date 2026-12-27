"use client";

import { AlertDialog as Radix } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import type { ActionResult } from "@/lib/action-result";
import { Button } from "./button";
import { FormError } from "./form";
import { useAction } from "./use-action";

/** A button that asks before it does something that cannot be taken back easily. */
export function ConfirmButton({
  label,
  title,
  description,
  confirm,
  action,
  success,
  onDone,
  tone = "danger",
  children,
  ...button
}: {
  /** Accessible name of the trigger, when its content is an icon or repeats per row. */
  label?: string;
  title: string;
  description: React.ReactNode;
  confirm: string;
  action: () => Promise<ActionResult<unknown>>;
  success?: string;
  onDone?: () => void;
  tone?: "danger" | "primary";
} & Pick<React.ComponentProps<typeof Button>, "variant" | "size" | "disabled" | "className" | "children">) {
  const [open, setOpen] = useState(false);
  const { run, pending, message, reset } = useAction();
  const done = useRef(false);
  useEffect(
    () => () => {
      // The deleted row took the button with it. Keep keyboard users on the page instead of at its start.
      if (done.current && document.activeElement === document.body) document.querySelector<HTMLElement>("main")?.focus();
    },
    [],
  );
  return (
    <Radix.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        reset();
      }}
    >
      <Radix.Trigger asChild>
        <Button aria-label={label} title={label} {...button}>
          {children}
        </Button>
      </Radix.Trigger>
      <Radix.Portal>
        <Radix.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Radix.Content className="fixed top-1/2 left-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-lg border bg-raised p-5 shadow-pop">
          <Radix.Title className="text-base font-semibold break-words">{title}</Radix.Title>
          <Radix.Description asChild>
            <div className="mt-1 mb-5 text-ink-2">{description}</div>
          </Radix.Description>
          <FormError message={message} />
          <div className="mt-4 flex flex-wrap justify-end gap-2">
            <Radix.Cancel asChild>
              <Button variant="ghost">Cancel</Button>
            </Radix.Cancel>
            <Button
              variant={tone}
              disabled={pending}
              onClick={() =>
                run(action, {
                  success,
                  inline: true,
                  onSuccess: () => {
                    done.current = true;
                    setOpen(false);
                    onDone?.();
                  },
                })
              }
            >
              {pending ? "Working…" : confirm}
            </Button>
          </div>
        </Radix.Content>
      </Radix.Portal>
    </Radix.Root>
  );
}
