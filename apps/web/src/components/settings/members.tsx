"use client";

import { useState } from "react";
import type { Role } from "@/server/auth/permissions";
import type { MemberView } from "@/server/services/members";
import { addMemberAction, changeMemberRoleAction, removeMemberAction, resetMemberPasswordAction } from "@/server/actions/settings";
import { date } from "@/lib/format";
import { Button } from "../ui/button";
import { ConfirmButton } from "../ui/confirm";
import { Dialog } from "../ui/dialog";
import { inputStyles, SelectField, TextField } from "../ui/field";
import { Form } from "../ui/form";
import { Table, Td, Th } from "../ui/table";
import { useAction } from "../ui/use-action";

const ROLES: Record<Role, { label: string; can: string }> = {
  viewer: { label: "Viewer", can: "Sees everything except API keys, members and the audit log." },
  member: { label: "Member", can: "Also changes prompts, datasets, evaluations and alert rules." },
  admin: { label: "Admin", can: "Also manages projects, API keys and prices, and sees the audit log." },
  owner: { label: "Owner", can: "Also manages members." },
};
const roles = Object.entries(ROLES) as [Role, (typeof ROLES)[Role]][];

export function AddMember() {
  const empty = { name: "", email: "", role: "member" as Role, password: "" };
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState(empty);
  const { run, pending, message, fields, reset } = useAction();
  const bind = (key: "name" | "email" | "password") => ({
    value: values[key], error: fields[key], required: true, onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [key]: event.target.value }),
  });
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        reset();
      }}
      title="Add member"
      description="No email is sent. Give the address and the password to the person yourself; they can change the password after signing in."
      trigger={<Button>Add member</Button>}
    >
      <Form
        submit="Add member"
        pendingLabel="Adding…"
        pending={pending}
        fields={fields}
        message={Object.keys(fields).length ? undefined : message}
        onCancel={() => setOpen(false)}
        action={() =>
          run(() => addMemberAction(values), {
            inline: true,
            success: `${values.name} added`,
            onSuccess: () => {
              setOpen(false);
              setValues(empty);
            },
          })
        }
      >
        <TextField label="Name" autoComplete="off" {...bind("name")} />
        <TextField label="Email" type="email" autoComplete="off" {...bind("email")} />
        <SelectField label="Role" value={values.role} hint={ROLES[values.role].can} onChange={(event) => setValues({ ...values, role: event.target.value as Role })}>
          {roles.map(([value, { label }]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
        <TextField label="First password" type="text" autoComplete="off" spellCheck={false} hint="At least 12 characters." {...bind("password")} />
      </Form>
    </Dialog>
  );
}

function ResetPassword({ member }: { member: MemberView }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const { run, pending, message, reset } = useAction();
  return (
    <Dialog
      open={open}
      guard
      onOpenChange={(next) => {
        setOpen(next);
        setPassword("");
        reset();
      }}
      title={`Set a new password for ${member.name}`}
      description="Signs them out everywhere. Give them the new password yourself."
      trigger={
        <Button size="sm" aria-label={`Set password of ${member.name}`}>
          Set password
        </Button>
      }
    >
      <Form
        submit="Set password"
        pending={pending}
        fields={message ? { password: message } : {}}
        onCancel={() => setOpen(false)}
        action={() => run(() => resetMemberPasswordAction(member.userId, password), { inline: true, success: "Password set", onSuccess: () => setOpen(false) })}
      >
        <TextField label="New password" autoComplete="off" spellCheck={false} hint="At least 12 characters." value={password} onChange={(event) => setPassword(event.target.value)} error={message} required />
      </Form>
    </Dialog>
  );
}

function RoleSelect({ member }: { member: MemberView }) {
  const { run, pending } = useAction();
  return (
    <select
      aria-label={`Role of ${member.name}`}
      value={member.role}
      disabled={pending}
      onChange={(event) => run(() => changeMemberRoleAction(member.userId, event.target.value as Role), { success: "Role changed" })}
      className={`${inputStyles} h-8 w-28 min-w-28 text-xs`}
    >
      {roles.map(([value, { label }]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
}

export function MemberTable({ members }: { members: MemberView[] }) {
  return (
    <>
      <Table label="Members">
        <thead>
          <tr>
            <Th>Person</Th>
            <Th>Role</Th>
            <Th>Joined</Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {members.map((member) => (
            <tr key={member.userId}>
              <Td className="max-w-72 min-w-44">
                <span className="block truncate font-medium" title={member.name}>
                  {member.name}
                  {member.isYou && <span className="font-normal text-ink-2"> (you)</span>}
                </span>
                <span className="block truncate text-xs text-ink-2" title={member.email}>
                  {member.email}
                </span>
              </Td>
              <Td>
                <RoleSelect member={member} />
              </Td>
              <Td className="num whitespace-nowrap">{date(member.joinedAt)}</Td>
              <Td>
                {!member.isYou && (
                  <span className="flex justify-end gap-2">
                    <ResetPassword member={member} />
                    <ConfirmButton
                      size="sm"
                      variant="remove"
                      label={`Remove ${member.name}`}
                      title={`Remove ${member.name}?`}
                      description="They lose access at once. What they created stays."
                      confirm="Remove member"
                      success="Member removed"
                      action={() => removeMemberAction(member.userId)}
                    >
                      Remove
                    </ConfirmButton>
                  </span>
                )}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
      <dl className="grid gap-x-6 gap-y-1 border-t px-4 py-3 text-xs text-ink-2 sm:grid-cols-2">
        {roles.map(([value, { label, can }]) => (
          <div key={value}>
            <dt className="inline font-medium text-ink">{label}: </dt>
            <dd className="inline">{can}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
