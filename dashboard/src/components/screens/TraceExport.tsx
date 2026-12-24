import { useRef } from 'react';
import { Download } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
} from '../../ui/primitives/index.ts';

export function TraceExport({
  busy,
  noticeId,
  onConfirm,
}: {
  busy: boolean;
  noticeId: string;
  onConfirm: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={<Button variant="outline" size="sm" shape="pill" />}
        className="sv-export-btn"
        aria-describedby={noticeId}
        aria-busy={busy || undefined}
        disabled={busy}
      >
        <Download aria-hidden />
        {busy ? 'Exporting…' : 'Export .pftrace'}
      </AlertDialogTrigger>
      <AlertDialogContent initialFocus={cancel}>
        <AlertDialogTitle>Export device trace?</AlertDialogTitle>
        <AlertDialogDescription>
          The .pftrace file contains unfiltered system-wide process data from this device, including other
          apps, scheduler events, Binder and system_server. Review it before sharing.
        </AlertDialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <AlertDialogClose ref={cancel} render={<Button variant="outline" shape="pill" />}>
            Cancel
          </AlertDialogClose>
          <AlertDialogClose render={<Button shape="pill" />} onClick={onConfirm}>
            Export .pftrace
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
