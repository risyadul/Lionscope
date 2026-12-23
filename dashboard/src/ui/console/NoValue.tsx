import { NOT_AVAILABLE_YET } from '@lionscope/protocol/reports';

/** Empty table cell when status already conveys "Not available yet", preserving screen-reader text. */
export function NoValue({ label = NOT_AVAILABLE_YET }: { label?: string }) {
  return (
    <span className="font-normal text-ink-muted">
      <span aria-hidden="true">–</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
