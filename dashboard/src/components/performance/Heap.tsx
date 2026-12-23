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
  buttonVariants,
} from '../../ui/primitives/index.ts';
import { formatBytesCompact as bytes } from '../../lib/screenVisits.ts';
import { detailSchema, mutate, useResource, type HeapList } from './api.ts';

type Snapshot = HeapList['captures'][number];
function Summary({ summary }: { summary: Snapshot['summary'] }) {
  if (!summary) return <p>Summary · Not available yet</p>;
  const stats =
    summary.type === 'hprof'
      ? [
          ['Heap records', bytes(summary.heapDumpBytes)],
          ['Class records', summary.loadClassCount],
          ['UTF-8 records', summary.utf8Count],
        ]
      : [
          ['Shallow size', bytes(summary.shallowBytes)],
          ['Objects', summary.totalObjects],
          ['Reachable', summary.reachableObjects],
        ];
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{summary.type === 'hprof' ? 'HPROF records' : 'Heap graph'}</strong>
        <span className="perf-badge">✓ Measured</span>
      </div>
      {summary.type === 'hprof' && !summary.complete && (
        <p>Partial scan · counts cover scanned records only</p>
      )}
      <dl className="heap-stats">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {summary.type === 'perfetto' && summary.topClasses.length > 0 && (
        <table className="heap-classes">
          <thead>
            <tr>
              <th>Class</th>
              <th>Objects</th>
              <th>Shallow</th>
            </tr>
          </thead>
          <tbody>
            {summary.topClasses.map((row, index) => (
              <tr key={index}>
                <td>
                  <code>{row.name}</code>
                </td>
                <td>{row.objects}</td>
                <td>{bytes(row.shallowBytes)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>Retained size and leak suspects · Not available yet</p>
    </>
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
    <section className="perf-card">
      <strong>{item.packageName}</strong>
      <code>
        {item.serial} · API {item.apiLevel} · {new Date(item.createdAt).toLocaleString()}
      </code>
      <p>File size · {bytes(item.sizeBytes)}</p>
      {baseline && delta !== null && (
        <p>
          File change · {delta > 0 ? '+' : delta < 0 ? '−' : ''}
          {bytes(Math.abs(delta))} vs {new Date(baseline.createdAt).toLocaleString()}
        </p>
      )}
      {error ? (
        <p role="alert">{error}</p>
      ) : data ? (
        <Summary summary={data.capture.summary} />
      ) : (
        <p>Loading summary…</p>
      )}
      <p>Raw dumps can contain credentials and personal data. Review before sharing.</p>
      <div className="flex flex-wrap gap-2">
        <a className={buttonVariants({ variant: 'outline', size: 'sm' })} href={url + '/download'} download>
          <Download aria-hidden />
          Download .{item.type === 'hprof' ? 'hprof' : 'pftrace'}
        </a>
        <AlertDialog>
          <AlertDialogTrigger disabled={deleting} render={<Button size="sm" variant="destructive" />}>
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
      {failure && <p role="alert">{failure}</p>}
    </section>
  );
}

export function Heap({ data, error, refresh }: { data?: HeapList; error?: string; refresh: () => void }) {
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
  return (
    <div className="perf-list heap-view">
      <section className="perf-history">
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
                    <button
                      type="button"
                      className="heap-row"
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
                    </button>
                  ))}
                </div>
                {items.length > 1 && !baseline && <p>No earlier snapshot for this app, device and format.</p>}
              </>
            )}
          </>
        )}
      </section>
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
