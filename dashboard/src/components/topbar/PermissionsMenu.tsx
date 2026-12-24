import { ShieldCheck } from 'lucide-react';
import { useCallback, useId, useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Switch,
} from '../../ui/primitives/index.ts';
import type { Permissions } from '@lionscope/protocol/wire';
import './permissions.css';

const ROWS: { key: keyof Permissions; title: string; description: string }[] = [
  {
    key: 'deviceControl',
    title: 'Agent device control',
    description: 'Let agents inspect and operate devices, edit Views, mock requests and change location.',
  },
  {
    key: 'networkBodies',
    title: 'Network bodies for agents',
    description: 'Let agents read captured request and response bodies. Dashboard capture is independent.',
  },
  {
    key: 'storageRead',
    title: 'Storage read',
    description:
      'Browse preferences and registered databases, and run SELECT queries in the dashboard and tools.',
  },
  {
    key: 'storageWrite',
    title: 'Storage write',
    description: 'Edit or delete data and run INSERT, UPDATE and DELETE. Requires Storage read.',
  },
];

export function PermissionsMenu({
  permissions,
  isOnline,
}: {
  permissions: Permissions | null;
  isOnline: boolean;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        type="button"
        className="permissions-trigger touch-target touch-target-icon inline-flex size-8 items-center justify-center gap-2 rounded-lg text-ink hover:bg-raised"
        aria-label="Permissions"
        disabled={!isOnline || permissions === null}
        aria-haspopup="dialog"
        title={
          !isOnline
            ? 'Offline — waiting for the server'
            : permissions === null
              ? 'Update the server to manage permissions'
              : 'Manage debugging permissions'
        }
      >
        <ShieldCheck size={17} />
        <span>Permissions</span>
      </DialogTrigger>
      {open && permissions && (
        <PermissionDialog permissions={permissions} isOnline={isOnline} onClose={close} />
      )}
    </Dialog>
  );
}

function PermissionDialog({
  permissions,
  isOnline,
  onClose,
}: {
  permissions: Permissions;
  isOnline: boolean;
  onClose: () => void;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (key: keyof Permissions, value: boolean) => {
    if (pending || !isOnline) return;
    setPending(true);
    setError(null);
    try {
      const response = await fetch('/api/permissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lionscope-Settings': '1' },
        body: JSON.stringify({ [key]: value }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('save failed');
      // The server broadcasts the accepted state to every dashboard; a late HTTP answer must not replace it.
    } catch {
      setError(
        'Could not confirm the change. Check the current switches after reconnecting before trying again.',
      );
    } finally {
      setPending(false);
    }
  };
  return (
    <DialogContent
      className="permissions-dialog"
      showCloseButton={false}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="permissions-heading">
        <DialogTitle>Permissions</DialogTitle>
        <Button variant="secondary" size="sm" shape="pill" type="button" onClick={onClose} autoFocus>
          Close
        </Button>
      </div>
      <p className="permissions-note">Changes apply immediately and are saved for this server port.</p>
      <div className="permissions-rows" aria-busy={pending}>
        {ROWS.map(({ key, title, description }) => (
          <label className="permissions-row" key={key}>
            <span>
              <span className="permissions-label">{title}</span>
              <span id={`${id}-${key}`} className="permissions-description">
                {description}
              </span>
            </span>
            <Switch
              checked={permissions[key]}
              disabled={!isOnline || pending}
              aria-label={title}
              aria-describedby={id + '-' + key}
              onCheckedChange={(checked) => void change(key, checked)}
            />
          </label>
        ))}
      </div>
      <p className="permissions-note" role="status">
        {!isOnline
          ? 'Offline — waiting for the server.'
          : pending
            ? 'Saving permissions…'
            : 'Turning read off also turns off write. Enabling write also enables read. Actions in progress may finish.'}
      </p>
      {error && (
        <p className="permissions-error" role="alert">
          {error}
        </p>
      )}
    </DialogContent>
  );
}
