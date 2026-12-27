import { PageSkeleton, PanelsSkeleton } from "@/components/skeletons";

export default function Loading() {
  return (
    <PageSkeleton filters={5}>
      <PanelsSkeleton />
      <PanelsSkeleton className="h-64" />
    </PageSkeleton>
  );
}
