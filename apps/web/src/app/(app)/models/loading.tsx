import { PageSkeleton, TableSkeleton } from "@/components/skeletons";

export default function Loading() {
  return (
    <PageSkeleton filters={5}>
      <TableSkeleton />
    </PageSkeleton>
  );
}
