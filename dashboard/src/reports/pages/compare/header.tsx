import { ArrowLeftRight } from 'lucide-react';
import {
  SessionPicker,
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
} from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import { describeCompareOption, isImportedCopy, resolveComparePair } from '../../lib/compareModel.ts';
import { Button } from '../../primitives/index.ts';

interface CompareHeaderProps {
  sessions: readonly ReportsSessionListItem[];
  beforeItem: ReportsSessionListItem | null;
  afterItem: ReportsSessionListItem | null;
  beforeIdForChange: string | null;
  afterIdForChange: string | null;
  onChangePair: (beforeId: string | null, afterId: string | null) => void;
}

/** Before/After session pickers and Swap control placed in the Console header bar on Compare. */
function CompareHeader({
  sessions,
  beforeItem,
  afterItem,
  beforeIdForChange,
  afterIdForChange,
  onChangePair,
}: CompareHeaderProps) {
  const canSwap = Boolean(beforeItem && afterItem && beforeItem.id !== afterItem.id);
  return (
    <div className="grid w-full items-center gap-x-3 gap-y-2 max-sm:grid-cols-[48px_minmax(0,1fr)_44px] sm:grid-cols-[auto_minmax(0,1fr)_auto_auto_minmax(0,1fr)] xl:w-auto xl:grid-cols-[auto_300px_auto_auto_300px]">
      <span className="text-sm text-ink-muted">Before</span>
      <SessionPicker
        label="Before session"
        value={beforeItem}
        sessions={sessions}
        onSelect={(id) => onChangePair(id, afterIdForChange)}
        describe={(candidate) => describeCompareOption(candidate, afterItem)}
        isDisabled={(candidate) => afterItem !== null && candidate.id === afterItem.id}
        isImported={isImportedCopy}
        className="w-full"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        disabled={!canSwap}
        onClick={() => {
          if (beforeItem && afterItem) onChangePair(afterItem.id, beforeItem.id);
        }}
        aria-label="Swap before and after"
        title="Swap before and after"
        className="max-sm:row-span-2 max-sm:h-full max-sm:w-11"
      >
        <ArrowLeftRight className="size-4 max-sm:rotate-90" aria-hidden="true" />
      </Button>
      <span className="text-sm text-ink-muted">After</span>
      <SessionPicker
        label="After session"
        value={afterItem}
        sessions={sessions}
        onSelect={(id) => onChangePair(beforeIdForChange, id)}
        describe={(candidate) => describeCompareOption(candidate, beforeItem)}
        isDisabled={(candidate) => beforeItem !== null && candidate.id === beforeItem.id}
        isImported={isImportedCopy}
        className="w-full"
      />
    </div>
  );
}

/** Owned by R17 (Compare): places Before/After pickers and Swap into `ConsoleShell`'s header. */
export function buildCompareHeader(ctx: ReportsPageHeaderContext): ReportsPageHeaderResult {
  if (ctx.sessionsStatus !== 'ready' || ctx.sessions.length < 2) {
    return { header: null };
  }

  const resolution = resolveComparePair(ctx.route, ctx.sessions);
  const byId = (id: string | null) => (id ? (ctx.sessions.find((item) => item.id === id) ?? null) : null);

  let beforeItem: ReportsSessionListItem | null = null;
  let afterItem: ReportsSessionListItem | null = null;
  let beforeIdForChange: string | null = ctx.route.before;
  let afterIdForChange: string | null = ctx.route.after;

  if (resolution.status === 'ready') {
    beforeItem = resolution.before;
    afterItem = resolution.after;
    beforeIdForChange = resolution.before.id;
    afterIdForChange = resolution.after.id;
  } else if (resolution.status === 'pick_before') {
    afterItem = resolution.after;
    beforeIdForChange = null;
    afterIdForChange = resolution.after.id;
  } else if (resolution.status === 'same') {
    beforeItem = resolution.session;
    afterItem = resolution.session;
    beforeIdForChange = resolution.beforeId;
    afterIdForChange = resolution.afterId;
  } else if (resolution.status === 'missing') {
    beforeItem = byId(resolution.beforeId);
    afterItem = byId(resolution.afterId);
    beforeIdForChange = resolution.beforeId ?? ctx.route.before;
    afterIdForChange = resolution.afterId ?? ctx.route.after;
  }

  return {
    header: (
      <CompareHeader
        sessions={ctx.sessions}
        beforeItem={beforeItem}
        afterItem={afterItem}
        beforeIdForChange={beforeIdForChange}
        afterIdForChange={afterIdForChange}
        onChangePair={ctx.onChangeComparePair}
      />
    ),
  };
}
