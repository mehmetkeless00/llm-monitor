import { PageSkeleton, TableSkeleton } from "@/components/skeletons";

export default function Loading() {
  return (
    <PageSkeleton filters={9}>
      <TableSkeleton rows={14} />
    </PageSkeleton>
  );
}
