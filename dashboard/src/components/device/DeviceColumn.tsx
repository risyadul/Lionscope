import { Button } from '../../ui/primitives/index.ts';
import { Minus, Maximize2, Minimize2 } from 'lucide-react';
import { createPortal } from 'react-dom';
import { createContext, useContext, useState, useEffect, useRef, type ReactNode } from 'react';
import { CloseIcon, ExpandIcon, PhoneIcon } from './icons.tsx';
import './device.css';

const MirrorHeader = createContext<{
  host: HTMLDivElement | null;
  pinned: boolean;
  pin?: (value: boolean) => void;
} | null>(null);
export function MirrorTools({ children }: { children: ReactNode }) {
  const header = useContext(MirrorHeader);
  return header?.host ? createPortal(children, header.host) : children;
}
export function MirrorPin() {
  const header = useContext(MirrorHeader);
  if (!header?.pin) return null;
  return (
    <Button
      variant="outline"
      shape="pill"
      aria-pressed={header.pinned}
      onClick={() => header.pin?.(!header.pinned)}
    >
      {header.pinned ? 'Unpin mirror' : 'Pin mirror'}
    </Button>
  );
}
export const DEVICE_COLUMN_ID = 'device-column';
/** The page header button that opens the overlay drawer; focus returns to it when the drawer closes. */
export const DEVICE_TOGGLE_ID = 'device-toggle';

/** `docked`: a column beside the timeline. `overlay`: narrow viewports, a drawer over the page. */
export type DeviceColumnMode = 'docked' | 'overlay';

type Props = {
  mode: DeviceColumnMode;
  heading?: string;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  /** Name of the selected device, under the heading. */
  subtitle: string | null;
  /** Pinned open by the view: no collapse button. */
  isPinned?: boolean;
  children: ReactNode;
};

/** The right-hand Device column. Collapsed it is a slim rail; on narrow screens a drawer opened from the page header. */
export function DeviceColumn({
  heading = 'Device',
  mode,
  isOpen,
  onOpenChange,
  subtitle,
  isPinned = false,
  children,
}: Props) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [pinned, setPinned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const isOverlay = mode === 'overlay';

  useEffect(() => {
    if (!isOverlay || !isOpen) return;
    ref.current?.focus();
    // Focus outside the drawer: bubble phase and only if unhandled (one Escape closes one thing).
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      onOpenChange(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      // The drawer is gone with whatever had focus in it: hand focus back to its toggle.
      if (document.activeElement === null || document.activeElement === document.body) {
        document.getElementById(DEVICE_TOGGLE_ID)?.focus();
      }
    };
  }, [isOverlay, isOpen, onOpenChange]);

  if (isOverlay && !isOpen) return null;

  if (!isOpen) {
    return (
      <aside
        id={DEVICE_COLUMN_ID}
        className="device-col flex"
        data-mode={mode}
        data-collapsed
        aria-label="Device"
      >
        <button
          type="button"
          className="device-rail"
          aria-expanded={false}
          aria-controls={DEVICE_COLUMN_ID}
          onClick={() => onOpenChange(true)}
          title="Show the device screen"
        >
          <ExpandIcon />
          <span className="device-rail-label">Device</span>
        </button>
      </aside>
    );
  }

  return (
    <>
      {isOverlay && (
        <div className="device-backdrop" aria-hidden="true" onClick={() => onOpenChange(false)} />
      )}
      <aside
        ref={ref}
        id={DEVICE_COLUMN_ID}
        className="device-col relative flex min-h-0 min-w-0 flex-col rounded-[12px] border border-divider bg-panel"
        data-expanded={expanded || undefined}
        data-mode={mode}
        aria-labelledby="device-col-title"
        tabIndex={isOverlay ? -1 : undefined}
        // Focus inside the drawer: it is the top layer, so it closes before anything behind it. Esc on the
        // focused screen never gets here (it is the device's Back button and stops propagating).
        onKeyDown={
          isOverlay
            ? (event) => {
                if (event.key !== 'Escape' || event.defaultPrevented) return;
                event.preventDefault();
                onOpenChange(false);
              }
            : undefined
        }
      >
        <header className="device-head flex h-16 shrink-0 items-center gap-1 px-3">
          <div className="device-head-text mr-auto min-w-0">
            <h2 id="device-col-title" className="m-0 text-base font-semibold">
              {heading}
            </h2>
            {subtitle && (
              <p className="device-head-name m-0 mt-1 truncate text-xs text-ink-muted">{subtitle}</p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1" ref={setHost} />
          {!isOverlay && (
            <Button
              size="icon"
              variant="ghost"
              aria-label={expanded ? 'Restore mirror size' : 'Expand mirror'}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </Button>
          )}
          {!isPinned && (!pinned || isOverlay) && (
            <Button
              size="icon"
              variant="ghost"
              type="button"
              className="device-collapse"
              aria-expanded={true}
              aria-controls={DEVICE_COLUMN_ID}
              aria-label={isOverlay ? 'Close the device screen' : 'Collapse the device column'}
              title={isOverlay ? 'Close' : 'Collapse'}
              onClick={() => onOpenChange(false)}
            >
              {isOverlay ? <CloseIcon /> : <Minus />}
            </Button>
          )}
        </header>
        <MirrorHeader.Provider value={{ host, pinned, pin: isPinned || isOverlay ? undefined : setPinned }}>
          <div className="device-body">{children}</div>
        </MirrorHeader.Provider>
      </aside>
    </>
  );
}

type ToggleProps = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
};

/** Page header button for the overlay drawer (narrow screens). */
export function DeviceToggle({ isOpen, onOpenChange }: ToggleProps) {
  return (
    <Button
      shape="pill"
      variant="secondary"
      aria-label={isOpen ? 'Hide mirror' : 'Show mirror'}
      id={DEVICE_TOGGLE_ID}
      type="button"
      className="device-toggle"
      aria-expanded={isOpen}
      aria-controls={isOpen ? DEVICE_COLUMN_ID : undefined}
      onClick={() => onOpenChange(!isOpen)}
    >
      <PhoneIcon />
      Mirror
    </Button>
  );
}
