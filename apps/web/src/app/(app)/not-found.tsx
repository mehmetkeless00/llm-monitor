import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { buttonStyles } from "@/components/ui/button";

export const metadata: Metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <>
      <PageHeader title="Not found" description="It does not exist, was deleted, or belongs to another workspace." />
      <Link href="/overview" className={buttonStyles()}>
        Open the overview
      </Link>
    </>
  );
}
