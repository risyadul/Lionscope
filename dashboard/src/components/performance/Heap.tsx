import { useRef, useState } from 'react';
import { Database, Download, Trash2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Badge,
  Card,
  StatCard,
  Table,
  buttonVariants,
} from '../../ui/primitives/index.ts';
import { formatBytesCompact as bytes } from '../../lib/screenVisits.ts';
import { detailSchema, mutate, useResource, type HeapList } from './api.ts';

type Snapshot = HeapList['captures'][number];
const unavailable = (
  <span className="block text-sm font-medium tracking-normal text-ink-muted">Not available yet</span>
);

function Breakdown({ summary }: { summary: Snapshot['summary'] }) {
  if (!summary) return <Card>Snapshot analysis{unavailable}</Card>;
  const graph = summary.type === 'perfetto';
  const total = graph ? summary.shallowBytes : summary.utf8Count + summary.loadClassCount;
  const rows = graph
    ? summary.topClasses.slice(0, 2).map((row) => ({ label: row.name, value: row.shallowBytes }))
    : [
        { label: 'Class records', value: summary.loadClassCount },
        { label: 'UTF-8 records', value: summary.utf8Count },
      ];
  const other = total - rows.reduce((sum, row) => sum + row.value, 0);
  if (other > 0) rows.push({ label: 'Other', value: other });
  const colors = ['var(--action)', 'var(--db)', 'var(--inflate)'];
  return (
    <Card className="space-y-4">
      <strong className="block">{graph ? 'Shallow size by class' : 'Class and UTF-8 records'}</strong>
      {total > 0 && (
        <div className="flex h-5 overflow-hidden rounded-md bg-raised" aria-hidden>
          {rows.map((row, i) => (
            <span key={i} style={{ width: (100 * row.value) / total + '%', backgroundColor: colors[i] }} />
          ))}
        </div>
      )}
      {rows.map((row, i) => (
        <div className="flex items-center gap-2 text-xs tabular-nums" key={i}>
          <span className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: colors[i] }} />
          <code className="mr-auto truncate" title={row.label}>
            {row.label}
          </code>
          <span className="whitespace-nowrap">{graph ? bytes(row.value) : row.value}</span>
          {total > 0 && (
            <span className="w-12 text-right text-ink-muted">{((row.value / total) * 100).toFixed(1)}%</span>
          )}
        </div>
      ))}
      {graph ? (
        <p>
          {summary.totalObjects.toLocaleString()} objects · {summary.reachableObjects.toLocaleString()}{' '}
          reachable
        </p>
      ) : (
        !summary.complete && <p>Partial scan · counts cover scanned records only</p>
      )}
    </Card>
  );
}

function Summary({ summary }: { summary: Snapshot['summary'] }) {
  if (!summary) return <p>Summary · Not available yet</p>;
  if (summary.type === 'hprof')
    return (
      <Table className="whitespace-nowrap">
        <thead>
          <tr>
            <th>HPROF record</th>
            <th>Measured value</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Heap segments</td>
            <td>{bytes(summary.heapDumpBytes)}</td>
          </tr>
          <tr>
            <td>Load class</td>
            <td>{summary.loadClassCount}</td>
          </tr>
          <tr>
            <td>UTF-8</td>
            <td>{summary.utf8Count}</td>
          </tr>
        </tbody>
      </Table>
    );
  return (
    <Table className="whitespace-nowrap">
      <thead>
        <tr>
          <th>Top classes</th>
          <th>Objects</th>
          <th>Shallow</th>
          <th>Evidence</th>
        </tr>
      </thead>
      <tbody>
        {summary.topClasses.length === 0 && (
          <tr>
            <td colSpan={4}>No class records available</td>
          </tr>
        )}
        {summary.topClasses.map((row, i) => (
          <tr key={i}>
            <td>
              <code>{row.name}</code>
            </td>
            <td>{row.objects.toLocaleString()}</td>
            <td className="whitespace-nowrap">{bytes(row.shallowBytes)}</td>
            <td>
              <Badge>✓ Measured</Badge>
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function SnapshotDetail({
  item,
  baseline,
  refresh,
}: {
  item: Snapshot;
  baseline?: Snapshot;
  refresh: () => void;
}) {
  const url = '/api/heap-dumps/' + item.id;
  const { data, error } = useResource(url, detailSchema, item.id);
  const [failure, setFailure] = useState('');
  const [deleting, setDeleting] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  async function remove() {
    setDeleting(true);
    try {
      await mutate(url, {}, 'DELETE');
      refresh();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : 'Delete failed.');
      setDeleting(false);
    }
  }
  const delta = baseline ? item.sizeBytes - baseline.sizeBytes : null;
  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <strong>{item.packageName}</strong>
        <code>
          {item.serial} · API {item.apiLevel} · {new Date(item.createdAt).toLocaleString()}
        </code>
        <div className="ml-auto flex flex-wrap gap-2">
          <a
            className={buttonVariants({ variant: 'outline', size: 'sm', shape: 'pill' })}
            href={url + '/download'}
            download
          >
            <Download aria-hidden />
            Download .{item.type === 'hprof' ? 'hprof' : 'pftrace'}
          </a>
          <AlertDialog>
            <AlertDialogTrigger
              disabled={deleting}
              render={<Button size="sm" shape="pill" variant="destructive" />}
            >
              <Trash2 aria-hidden />
              Delete
            </AlertDialogTrigger>
            <AlertDialogContent initialFocus={cancel}>
              <AlertDialogTitle>Delete snapshot?</AlertDialogTitle>
              <AlertDialogDescription>
                Permanently delete the {item.type} dump for {item.packageName} from{' '}
                {new Date(item.createdAt).toLocaleString()}?
              </AlertDialogDescription>
              <div className="flex justify-end gap-2">
                <AlertDialogClose ref={cancel} render={<Button variant="outline" />}>
                  Cancel
                </AlertDialogClose>
                <AlertDialogClose render={<Button variant="destructive" />} onClick={() => void remove()}>
                  Delete snapshot
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4">
        <p>File size · {bytes(item.sizeBytes)}</p>
        {baseline && delta !== null && (
          <p>
            File change · {delta > 0 ? '+' : delta < 0 ? '−' : ''}
            {bytes(Math.abs(delta))} vs {new Date(baseline.createdAt).toLocaleString()}
          </p>
        )}
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : data ? (
        <Summary summary={data.capture.summary} />
      ) : (
        <p>Loading summary…</p>
      )}
      <p>Raw dumps can contain credentials and personal data. Review before sharing.</p>
      {failure && <p role="alert">{failure}</p>}
    </Card>
  );
}

export function Heap({
  data,
  error,
  refresh,
  captureSlot,
  pid,
}: {
  captureSlot?: (element: HTMLDivElement | null) => void;
  pid?: number | null;
  data?: HeapList;
  error?: string;
  refresh: () => void;
}) {
  const [id, select] = useState('');
  const items = data?.captures.slice().sort((a, b) => b.createdAt - a.createdAt) ?? [];
  const selected = items.find((item) => item.id === id) ?? items[0];
  const baseline =
    selected &&
    items
      .slice(items.indexOf(selected) + 1)
      .find(
        (item) =>
          item.serial === selected.serial &&
          item.packageName === selected.packageName &&
          item.type === selected.type,
      );
  const max = Math.max(1, ...items.map((item) => item.sizeBytes));
  const summary = selected?.summary ?? null;
  return (
    <div className="perf-list heap-view">
      <div className="grid gap-3 lg:grid-cols-[minmax(0,2.4fr)_minmax(280px,1fr)]">
        <div className="grid min-w-0 gap-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4 [&_strong]:text-[clamp(1.25rem,2.2vw,2rem)]">
            <StatCard
              label="Shallow Heap"
              value={summary?.type === 'perfetto' ? bytes(summary.shallowBytes) : unavailable}
            />
            <StatCard label="Retained Heap" value={unavailable} />
            <StatCard
              label="Classes"
              value={
                summary
                  ? (summary.type === 'hprof'
                      ? summary.loadClassCount
                      : summary.topClasses.length
                    ).toLocaleString()
                  : unavailable
              }
            >
              {summary && (
                <span className="text-xs text-ink-muted">
                  {summary.type === 'hprof' ? 'Load records' : 'Top classes shown'}
                </span>
              )}
            </StatCard>
            <StatCard label="Leak Suspects" value={unavailable} />
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <Card className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between">
                <strong>Snapshot history</strong>
                <Button size="sm" variant="ghost" onClick={refresh}>
                  Refresh
                </Button>
              </div>
              {error ? (
                <p role="alert">{error}</p>
              ) : !data ? (
                <p>Loading snapshots…</p>
              ) : (
                <>
                  <p>
                    {items.length} / {data.limits.count} · {bytes(data.usedBytes)} of{' '}
                    {bytes(data.limits.totalBytes)} · Oldest eligible dump evicted first
                  </p>
                  {!selected ? (
                    <div className="perf-empty">
                      <Database aria-hidden />
                      No snapshots yet
                    </div>
                  ) : (
                    <>
                      <div>
                        {items.map((item, index) => (
                          <Button
                            variant="ghost"
                            className="heap-row h-auto whitespace-normal"
                            key={item.id}
                            aria-pressed={selected.id === item.id}
                            onClick={() => select(item.id)}
                          >
                            <span>
                              #{items.length - index} · {item.type.toUpperCase()}
                              <small>
                                {item.packageName} · {new Date(item.createdAt).toLocaleTimeString()}
                              </small>
                            </span>
                            <progress aria-hidden value={item.sizeBytes} max={max} />
                            {bytes(item.sizeBytes)}
                          </Button>
                        ))}
                      </div>
                      {items.length > 1 && !baseline && (
                        <p>No earlier snapshot for this app, device and format.</p>
                      )}
                    </>
                  )}
                </>
              )}
            </Card>
            <Breakdown summary={summary} />
          </div>
        </div>
        <div className="min-w-0 space-y-2">
          {pid != null && (
            <div className="flex flex-wrap gap-2">
              <Badge>Live PID {pid}</Badge>
              <Badge variant={data?.readiness.debuggable ? 'ok' : 'neutral'}>
                {data?.readiness.debuggable == null
                  ? 'Debuggable · Not available yet'
                  : data.readiness.debuggable
                    ? 'Debuggable'
                    : 'Non-debuggable'}
              </Badge>
              {data?.readiness.apiLevel && <Badge>API {data.readiness.apiLevel}</Badge>}
            </div>
          )}
          <div ref={captureSlot} />
        </div>
      </div>
      {!selected && (
        <Card>
          Snapshot records<p>No measurements available. Capture a dump to inspect records.</p>
        </Card>
      )}
      {selected && (
        <SnapshotDetail
          key={selected.id}
          item={selected}
          baseline={baseline}
          refresh={() => {
            select('');
            refresh();
          }}
        />
      )}
    </div>
  );
}
