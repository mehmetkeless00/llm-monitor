import Link from "next/link";
import { Wordmark } from "@/components/brand";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-sm flex-col px-5 py-8">
      <Link href="/" className="self-start rounded-sm">
        <Wordmark />
      </Link>
      <main className="my-auto py-12">{children}</main>
    </div>
  );
}
