"use client";

import { useTheme } from "next-themes";
import { useState, useSyncExternalStore } from "react";
import { changePasswordAction } from "@/server/actions/settings";
import { TextField } from "../ui/field";
import { Form } from "../ui/form";
import { useAction } from "../ui/use-action";

export function ChangePassword({ email }: { email: string }) {
  const empty = { currentPassword: "", newPassword: "", repeat: "" };
  const [values, setValues] = useState(empty);
  const [mismatch, setMismatch] = useState<Record<string, string>>({});
  const { run, pending, message, fields } = useAction();
  const errors: Record<string, string> = Object.keys(mismatch).length ? mismatch : fields;
  const bind = (key: keyof typeof empty) => ({
    type: "password", value: values[key], error: errors[key], required: true,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [key]: event.target.value }),
  });
  return (
    <Form
      submit="Change password"
      pending={pending}
      fields={errors}
      message={Object.keys(errors).length ? undefined : message}
      className="max-w-sm"
      action={() => {
        if (values.newPassword !== values.repeat) return setMismatch({ repeat: "The two passwords are not the same." });
        setMismatch({});
        run(() => changePasswordAction({ currentPassword: values.currentPassword, newPassword: values.newPassword }), {
          inline: true, success: "Password changed. Your other sessions were signed out.", onSuccess: () => setValues(empty),
        });
      }}
    >
      {/* Tells password managers which account this is. */}
      <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
      <TextField label="Current password" autoComplete="current-password" {...bind("currentPassword")} />
      <TextField label="New password" autoComplete="new-password" hint="At least 12 characters." {...bind("newPassword")} />
      <TextField label="New password again" autoComplete="new-password" {...bind("repeat")} />
    </Form>
  );
}

const THEMES = [["system", "Same as the system"], ["light", "Light"], ["dark", "Dark"]] as const;
const never = () => () => {};

export function ThemeChoice() {
  const { theme, setTheme } = useTheme();
  // The server cannot know the stored choice, so nothing is selected in its markup.
  const ready = useSyncExternalStore(never, () => true, () => false);
  return (
    <fieldset className="grid gap-2">
      <legend className="sr-only">Theme</legend>
      {THEMES.map(([value, label]) => (
        <label key={value} className="flex w-fit items-center gap-2.5">
          <input type="radio" name="theme" value={value} checked={ready && theme === value} onChange={() => setTheme(value)} className="size-4 accent-accent" />
          {label}
        </label>
      ))}
    </fieldset>
  );
}
