import { useRef } from 'react';
import { Upload } from 'lucide-react';
import { Button } from './button.tsx';
export function FileDropzone({
  label,
  accept,
  file,
  disabled,
  onFile,
}: {
  label: string;
  accept: string;
  file: File | null;
  disabled?: boolean;
  onFile: (file: File) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        aria-label={label}
        accept={accept}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.files?.[0];
          event.target.value = '';
          if (next) onFile(next);
        }}
      />
      <Button
        type="button"
        variant="outline"
        className="h-auto min-h-11 min-w-0 border-dashed bg-wash text-link"
        disabled={disabled}
        onClick={() => input.current?.click()}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          const next = event.dataTransfer.files[0];
          if (next && !disabled) onFile(next);
        }}
      >
        <Upload />
        <span className="truncate">{file?.name ?? 'Choose or drop ' + label}</span>
      </Button>
    </>
  );
}
