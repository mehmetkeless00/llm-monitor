import { PageSkeleton, PanelsSkeleton } from "@/components/skeletons";

export default function Loading() {
  return (
    <PageSkeleton filters={5}>
      <PanelsSkeleton columns="lg:grid-cols-2" count={4} className="h-72" />
    </PageSkeleton>
  );
}
