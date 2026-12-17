export interface DetailsHeaderProps {
  title: string;
}

/** Owned by R15 (Show details): header slot for inline or sheet visit detail views. */
export function DetailsHeader({ title }: DetailsHeaderProps) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <h3 className="truncate text-base font-semibold text-ink-strong">{title}</h3>
    </div>
  );
}
