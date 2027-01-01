export function RowSkeleton() {
  return (
    <div
      aria-hidden="true"
      className="h-[116px] motion-safe:animate-pulse rounded-(--radius) bg-bg-sunk"
    />
  );
}
