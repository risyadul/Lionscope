/**
 * Monochrome Lionscope reticle mark for the redesigned Reports console header and rail.
 */
export function BrandMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 22 22" aria-hidden="true" className="shrink-0 text-ink-muted">
      <circle cx="11" cy="11" r="7.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M11 0.75v4M11 17.25v4M0.75 11h4M17.25 11h4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="11" cy="11" r="2.8" fill="var(--brand-dot)" />
    </svg>
  );
}
