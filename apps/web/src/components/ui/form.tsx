"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { Button } from "./button";

export function FormError({ message }: { message?: string }) {
  return (
    <p role="alert" className={message ? "rounded-md bg-danger-soft px-3 py-2 text-sm text-danger" : "hidden"}>
      {message}
    </p>
  );
}

/**
 * A form whose fields are controlled by the caller, so nothing typed is lost on an
 * error. After a refused submit the first field with a problem gets the focus.
 */
export function Form({
  action,
  submit,
  pending,
  pendingLabel = "Saving…",
  message,
  fields,
  onCancel,
  disabled,
  className,
  children,
}: {
  action: () => void;
  submit: string;
  pending: boolean;
  pendingLabel?: string;
  message?: string;
  fields: Record<string, string>;
  onCancel?: () => void;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (Object.keys(fields).length) ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [fields]);
  return (
    <form
      ref={ref}
      noValidate
      className={cn("grid gap-4", className)}
      onSubmit={(event) => {
        event.preventDefault();
        // Dialog forms can sit inside another form in the React tree.
        event.stopPropagation();
        // The browser reports "12e" as an empty value, which would be saved as "no value".
        const garbled = [...event.currentTarget.elements].find((element) => element instanceof HTMLInputElement && element.validity.badInput) as HTMLInputElement | undefined;
        if (garbled) garbled.reportValidity();
        else if (!pending) action();
      }}
    >
      {children}
      <FormError message={message} />
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" variant="primary" disabled={pending || disabled}>
          {pending ? pendingLabel : submit}
        </Button>
      </div>
    </form>
  );
}
