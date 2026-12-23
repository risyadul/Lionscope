import { ArrowLeftRight } from 'lucide-react';
import {
  SessionPicker,
  type ReportsPageHeaderContext,
  type ReportsPageHeaderResult,
} from '../../console/index.ts';
import type { ReportsSessionListItem } from '../../lib/api.ts';
import {
  describeCompareOption,
  isImportedCopy,
  resolveComparePair,
  resolveMissingPairSelection,
} from '../../lib/compareModel.ts';
import { Button } from '../../primitives/index.ts';

interface CompareHeaderProps {
  sessions: readonly ReportsSessionListItem[];
  beforeItem: ReportsSessionListItem | null;
  afterItem: ReportsSessionListItem | null;
  onSelectBefore: (id: string) => void;
  onSelectAfter: (id: string) => void;
  onSwap: () => void;
}

/** Before/After session pickers and Swap control placed in the Console header bar on Compare. */
function CompareHeader({
  sessions,
  beforeItem,
  afterItem,
  onSelectBefore,
  onSelectAfter,
  onSwap,
}: CompareHeaderProps) {
  const canSwap = Boolean(beforeItem && afterItem && beforeItem.id !== afterItem.id);
  return (
    <div className="report-panel grid w-full items-center gap-x-3 p-3 sm:p-4 gap-y-2 max-sm:grid-cols-[48px_minmax(0,1fr)_44px] sm:grid-cols-[auto_minmax(0,1fr)_auto_auto_minmax(0,1fr)]">
      <span className="text-sm text-ink-muted">Before</span>
      <SessionPicker
        label="Before session"
        value={beforeItem}
        sessions={sessions}
        onSelect={onSelectBefore}
        describe={(candidate) => describeCompareOption(candidate, afterItem)}
        isDisabled={(candidate) => afterItem !== null && candidate.id === afterItem.id}
        isImported={isImportedCopy}
        className="w-full"
      />
      <Button
        type="button"
        variant="outline"
        size="icon"
        disabled={!canSwap}
        onClick={onSwap}
        aria-label="Swap before and after"
        title="Swap before and after"
        className="rounded-full gap-2 sm:w-auto sm:px-4 max-sm:row-span-2 max-sm:h-full max-sm:w-11"
      >
        <ArrowLeftRight className="size-4 max-sm:rotate-90" aria-hidden="true" />
        <span className="max-sm:hidden">Swap</span>
      </Button>
      <span className="text-sm text-ink-muted">After</span>
      <SessionPicker
        label="After session"
        value={afterItem}
        sessions={sessions}
        onSelect={onSelectAfter}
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
  let onSelectBefore = (id: string) => ctx.onChangeComparePair(id, ctx.route.after);
  let onSelectAfter = (id: string) => ctx.onChangeComparePair(ctx.route.before, id);

  if (resolution.status === 'ready') {
    beforeItem = resolution.before;
    afterItem = resolution.after;
    const beforeId = resolution.before.id;
    const afterId = resolution.after.id;
    onSelectBefore = (id) => ctx.onChangeComparePair(id, afterId);
    onSelectAfter = (id) => ctx.onChangeComparePair(beforeId, id);
  } else if (resolution.status === 'pick_before') {
    afterItem = resolution.after;
    const afterId = resolution.after.id;
    onSelectBefore = (id) => ctx.onChangeComparePair(id, afterId);
    onSelectAfter = (id) => ctx.onChangeComparePair(null, id);
  } else if (resolution.status === 'pick_after') {
    beforeItem = resolution.before;
    const beforeId = resolution.before.id;
    onSelectBefore = (id) => ctx.onChangeComparePair(id, null);
    onSelectAfter = (id) => ctx.onChangeComparePair(beforeId, id);
  } else if (resolution.status === 'same') {
    beforeItem = resolution.session;
    afterItem = resolution.session;
    const beforeId = resolution.beforeId;
    const afterId = resolution.afterId;
    onSelectBefore = (id) => ctx.onChangeComparePair(id, afterId);
    onSelectAfter = (id) => ctx.onChangeComparePair(beforeId, id);
  } else if (resolution.status === 'missing') {
    beforeItem = byId(resolution.beforeId);
    afterItem = byId(resolution.afterId);
    onSelectBefore = (id) => {
      const next = resolveMissingPairSelection('before', id, resolution, ctx.sessions);
      ctx.onChangeComparePair(next.beforeId, next.afterId);
    };
    onSelectAfter = (id) => {
      const next = resolveMissingPairSelection('after', id, resolution, ctx.sessions);
      ctx.onChangeComparePair(next.beforeId, next.afterId);
    };
  }

  return {
    header: (
      <CompareHeader
        sessions={ctx.sessions}
        beforeItem={beforeItem}
        afterItem={afterItem}
        onSelectBefore={onSelectBefore}
        onSelectAfter={onSelectAfter}
        onSwap={() => {
          if (beforeItem && afterItem) ctx.onChangeComparePair(afterItem.id, beforeItem.id);
        }}
      />
    ),
  };
}
