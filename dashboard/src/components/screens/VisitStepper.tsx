export function VisitStepper({
  visitIndex,
  totalVisits,
  onStepVisit,
}: {
  visitIndex: number;
  totalVisits: number;
  onStepVisit: (delta: -1 | 1) => void;
}) {
  if (totalVisits <= 1 || visitIndex < 0) return null;
  return (
    <div className="sv-stepper" aria-label="Step between visits">
      <button
        type="button"
        className="btn sv-btn-icon"
        aria-label="Newer visit"
        disabled={visitIndex <= 0}
        onClick={() => onStepVisit(-1)}
      >
        ‹
      </button>
      <span className="sv-step-pos mono">
        {visitIndex + 1} / {totalVisits}
      </span>
      <button
        type="button"
        className="btn sv-btn-icon"
        aria-label="Older visit"
        disabled={visitIndex < 0 || visitIndex >= totalVisits - 1}
        onClick={() => onStepVisit(1)}
      >
        ›
      </button>
    </div>
  );
}
