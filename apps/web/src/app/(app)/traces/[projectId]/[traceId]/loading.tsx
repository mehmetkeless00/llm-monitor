import { PageSkeleton, PanelsSkeleton } from "@/components/skeletons";

export default function Loading() {
  return (
    <PageSkeleton>
      <PanelsSkeleton count={2} columns="xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]" />
    </PageSkeleton>
  );
}
