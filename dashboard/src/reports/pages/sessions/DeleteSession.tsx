import { useRef, useState } from 'react';
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Button,
} from '../../primitives/index.ts';

export interface DeleteSessionProps {
  title: string;
  kept: boolean;
  isDisabled: boolean;
  isDeleting: boolean;
  isExporting: boolean;
  exportError: string | null;
  onExport: () => void;
  onDelete: () => void;
}

/** Isolated bottom destructive control backed by an accessible `AlertDialog` with Cancel focused first. */
export function DeleteSession({
  title,
  kept,
  isDisabled,
  isDeleting,
  isExporting,
  exportError,
  onExport,
  onDelete,
}: DeleteSessionProps) {
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmedRef = useRef(false);

  return (
    <>
      <Button
        ref={triggerRef}
        aria-label={isDeleting ? 'Deleting…' : 'Delete this session…'}
        type="button"
        variant="ghost"
        disabled={isDisabled}
        onClick={() => {
          confirmedRef.current = false;
          setIsOpen(true);
        }}
        className="-ml-2.5 text-slow-text hover:text-slow-text"
      >
        {isDeleting ? 'Deleting…' : 'Delete'}
      </Button>
      <AlertDialog open={isOpen} onOpenChange={setIsOpen}>
        <AlertDialogContent
          initialFocus={cancelRef}
          finalFocus={() => (confirmedRef.current ? false : triggerRef.current)}
        >
          <AlertDialogTitle>Delete “{title}”?</AlertDialogTitle>
          <AlertDialogDescription>
            This removes the recording from this computer. It cannot be undone.
            {kept && ' You marked it as kept. Deleting removes it anyway.'}
          </AlertDialogDescription>
          <p className="text-sm">
            Might need it later?{' '}
            <button
              type="button"
              disabled={isExporting}
              onClick={onExport}
              className="link touch-target inline-flex items-center"
            >
              {isExporting ? 'Exporting…' : 'Export it first'}
            </button>
          </p>
          {exportError && (
            <p role="alert" className="text-xs text-slow-text">
              {exportError}
            </p>
          )}
          <div className="mt-1 flex flex-wrap justify-end gap-2">
            <AlertDialogClose ref={cancelRef} render={<Button type="button" variant="outline" />}>
              Cancel
            </AlertDialogClose>
            <Button
              type="button"
              disabled={isDeleting}
              onClick={() => {
                confirmedRef.current = true;
                setIsOpen(false);
                onDelete();
              }}
              className="bg-slow-fill text-slow-fill-ink hover:bg-slow-fill/90"
            >
              Delete session
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
