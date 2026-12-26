import { AppShell } from "@/components/shell/app-shell";
import { requireUser } from "@/server/auth/current";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  return (
    <AppShell user={{ name: user.userName, email: user.userEmail, role: user.role }} workspace={{ name: user.orgName, isDemo: user.isDemo }}>
      {children}
    </AppShell>
  );
}
