"use client";

import { useActionState, useState, useTransition } from "react";
import { demoLoginAction, loginAction, setupAction } from "@/server/actions/auth";
import { Button } from "./ui/button";
import { TextField } from "./ui/field";
import { FormError } from "./ui/form";

export function LoginForm() {
  // Controlled, because React clears a form after its action, also after a wrong password.
  const [email, setEmail] = useState("");
  const [state, action, pending] = useActionState(loginAction, null);
  return (
    <form action={action} className="mt-6 grid gap-4">
      <FormError message={state && !state.ok ? state.message : undefined} />
      <TextField label="Email" name="email" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required />
      <TextField label="Password" name="password" type="password" autoComplete="current-password" required />
      <Button type="submit" variant="primary" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}

export function DemoButton({ size = "md" }: { size?: "md" | "lg" }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  return (
    <div className="grid gap-2">
      <Button
        size={size}
        disabled={pending}
        onClick={() =>
          start(async () => {
            const result = await demoLoginAction();
            if (result && !result.ok) setError(result.message);
          })
        }
      >
        {pending ? "Opening…" : "Explore the demo"}
      </Button>
      <FormError message={error} />
    </div>
  );
}

export function SetupForm({ needsToken }: { needsToken: boolean }) {
  // Controlled, because React clears a form after its action and a typing mistake should not cost everything typed.
  const [values, setValues] = useState({ workspace: "", name: "", email: "" });
  const [state, action, pending] = useActionState(setupAction, null);
  const errors = state && !state.ok ? (state.fields ?? {}) : {};
  const bind = (name: keyof typeof values) => ({
    name,
    value: values[name],
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [name]: event.target.value }),
    error: errors[name],
    required: true,
  });
  return (
    <form action={action} className="mt-6 grid gap-4">
      <FormError message={state && !state.ok && !state.fields ? state.message : undefined} />
      <TextField label="Workspace name" {...bind("workspace")} autoComplete="organization" />
      <TextField label="Your name" {...bind("name")} autoComplete="name" />
      <TextField label="Email" type="email" {...bind("email")} autoComplete="username" />
      <TextField label="Password" name="password" type="password" autoComplete="new-password" minLength={12} hint="At least 12 characters." error={errors.password} required />
      {needsToken && <TextField label="Setup token" name="setupToken" type="password" autoComplete="off" hint="The value of SETUP_TOKEN on the server." required />}
      <Button type="submit" variant="primary" disabled={pending}>
        {pending ? "Creating…" : "Create workspace"}
      </Button>
    </form>
  );
}
