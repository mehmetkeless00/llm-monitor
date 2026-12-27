"use client";

import { LogOut, Menu, Search, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Dialog } from "radix-ui";
import { useState } from "react";
import { logoutAction } from "@/server/actions/auth";
import { cn } from "@/lib/cn";
import { Wordmark } from "../brand";
import { Button } from "../ui/button";
import { CommandPalette } from "./command-palette";
import { NAV } from "./nav";
import { ThemeToggle } from "./theme-toggle";

type Props = {
  user: { name: string; email: string; role: string };
  workspace: { name: string; isDemo: boolean };
  children: React.ReactNode;
};

export function AppShell({ user, workspace, children }: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const sidebar = (
    <Sidebar user={user} workspace={workspace} onNavigate={() => setMenuOpen(false)} onSearch={() => setPaletteOpen(true)} />
  );
  return (
    <div className="lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#main" className="sr-only z-50 rounded-md bg-ink px-3 py-2 text-surface focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
        Skip to content
      </a>
      <aside className="sticky top-0 hidden h-dvh border-r lg:block">{sidebar}</aside>

      <header className="sticky top-0 z-20 flex items-center justify-between border-b bg-canvas px-3 py-2 lg:hidden">
        <Dialog.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <Dialog.Trigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open navigation">
              <Menu />
            </Button>
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-30 bg-black/40" />
            <Dialog.Content aria-describedby={undefined} className="fixed inset-y-0 left-0 z-40 w-72 max-w-[85vw] bg-canvas shadow-pop">
              <Dialog.Title className="sr-only">Navigation</Dialog.Title>
              <Dialog.Close asChild>
                <Button variant="ghost" size="icon" aria-label="Close navigation" className="absolute top-2.5 right-2">
                  <X />
                </Button>
              </Dialog.Close>
              {sidebar}
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
        <Link href="/overview" className="rounded-sm">
          <Wordmark />
        </Link>
        <Button variant="ghost" size="icon" aria-label="Search" onClick={() => setPaletteOpen(true)}>
          <Search />
        </Button>
      </header>

      <div className="min-w-0">
        {workspace.isDemo && (
          <section aria-label="About this workspace" className="border-b bg-warn-soft px-4 py-1.5 text-center text-xs text-warn" data-testid="demo-banner">
            Demo workspace. Every trace, cost and score here is synthetic.
          </section>
        )}
        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[90rem] px-4 py-6 outline-none sm:px-6 lg:px-8">
          {children}
        </main>
      </div>
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}

function Sidebar({ user, workspace, onNavigate, onSearch }: Omit<Props, "children"> & { onNavigate: () => void; onSearch: () => void }) {
  const pathname = usePathname();
  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-4">
      <Link href="/overview" onClick={onNavigate} className="mx-2 self-start rounded-sm">
        <Wordmark />
      </Link>
      <p className="mx-2 mt-1 truncate text-xs text-ink-2" title={workspace.name}>
        {workspace.name}
      </p>
      <button
        type="button"
        onClick={() => {
          onNavigate();
          onSearch();
        }}
        className="mt-4 flex h-9 items-center gap-2 rounded-md border bg-surface px-2.5 text-ink-2 hover:border-line-strong"
      >
        <Search className="size-4" aria-hidden />
        Search
        <kbd className="ml-auto font-mono text-2xs">⌘K</kbd>
      </button>
      <nav aria-label="Main" className="mt-5 grid gap-5">
        {NAV.map((group) => (
          <div key={group.label}>
            <h2 className="px-2 pb-1 text-xs text-ink-2">{group.label}</h2>
            <ul>
              {group.items.map(({ href, label, icon: Icon }) => {
                const active = pathname === href || pathname.startsWith(`${href}/`);
                return (
                  <li key={href}>
                    <Link
                      href={href}
                      onClick={onNavigate}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "flex h-8 items-center gap-2.5 rounded-md px-2 text-ink-2 hover:bg-sunken hover:text-ink",
                        active && "bg-accent-soft font-medium text-ink hover:bg-accent-soft [&_svg]:text-accent",
                      )}
                    >
                      <Icon className="size-4" aria-hidden />
                      {label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
      <div className="mt-auto flex items-center gap-1 border-t pt-3">
        <div className="min-w-0 flex-1 px-2">
          <p className="truncate font-medium">{user.name}</p>
          <p className="truncate text-xs text-ink-2 capitalize">{user.role}</p>
        </div>
        <ThemeToggle />
        <form action={logoutAction}>
          <Button type="submit" variant="ghost" size="icon" aria-label="Sign out" title="Sign out">
            <LogOut />
          </Button>
        </form>
      </div>
    </div>
  );
}
