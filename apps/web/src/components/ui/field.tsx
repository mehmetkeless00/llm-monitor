"use client";

import { useId } from "react";
import { cn } from "@/lib/cn";

export const inputStyles =
  "h-9 w-full rounded-md border border-line-strong bg-surface px-3 text-sm text-ink placeholder:text-ink-3 disabled:opacity-60 aria-invalid:border-danger max-sm:text-base";

type FieldProps = { label: string; hint?: React.ReactNode; error?: string; className?: string };

/** Ties label, hint and error to the control for screen readers. */
export function Field({
  label,
  hint,
  error,
  className,
  children,
}: FieldProps & {
  children: (props: { id: string; "aria-describedby"?: string; "aria-invalid"?: true }) => React.ReactNode;
}) {
  const id = useId();
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cn("grid content-start gap-1.5", className)}>
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children({ id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined })}
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-ink-2">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export function TextField({ label, hint, error, className, ...props }: FieldProps & Omit<React.ComponentProps<"input">, "className">) {
  return (
    <Field label={label} hint={hint} error={error} className={className}>
      {(control) => <input {...control} {...props} className={inputStyles} />}
    </Field>
  );
}

export function TextArea({ label, hint, error, className, mono, ...props }: FieldProps & { mono?: boolean } & Omit<React.ComponentProps<"textarea">, "className">) {
  return (
    <Field label={label} hint={hint} error={error} className={className}>
      {(control) => <textarea rows={4} {...control} {...props} className={cn(inputStyles, "h-auto py-2", mono && "font-mono text-xs")} />}
    </Field>
  );
}

export function SelectField({ label, hint, error, className, children, ...props }: FieldProps & Omit<React.ComponentProps<"select">, "className">) {
  return (
    <Field label={label} hint={hint} error={error} className={className}>
      {(control) => (
        <select {...control} {...props} className={cn(inputStyles, "pr-8")}>
          {children}
        </select>
      )}
    </Field>
  );
}
