import { useState, type ReactNode, type KeyboardEvent } from 'react';
import type { SessionState, AndroidCliStatusView } from '@lionscope/protocol/wire';
import {
  Activity,
  Layers,
  ArrowLeftRight,
  Database,
  Smartphone,
  Search,
  LayoutDashboard,
  History,
  GitCompare,
  Package,
  Monitor,
  Menu,
  Check,
  ChevronRight,
  X,
} from 'lucide-react';
import { VIEW_MODES, type ViewMode } from '../../lib/viewMode.ts';
import { isPlainClick, liveHref, navigate, useDashboardUrl } from '../../hooks/useViewMode.ts';
import {
  REPORTS_MENUS,
  REPORTS_MENU_LABELS,
  parseReportsUrlState,
  serializeReportsUrlState,
} from '../../reports/lib/urlState.ts';
import {
  Button,
  Input,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  DialogClose,
} from '../../ui/primitives/index.ts';
import { StatusPill } from './SessionControls.tsx';
import { CliPopover } from './Commands.tsx';
import { NavigationTooltip } from '../../ui/primitives/tooltip.tsx';
import { Help } from '../../ui/console/Help.tsx';

const icons = {
  profile: Activity,
  inspect: Layers,
  network: ArrowLeftRight,
  storage: Database,
  device: Smartphone,
  overview: LayoutDashboard,
  screens: Monitor,
  sessions: History,
  compare: GitCompare,
};
const groups = ['Live', 'Reports', 'Artifacts'] as const;
type Group = (typeof groups)[number];
type Props = {
  value: ViewMode;
  onChange: (mode: ViewMode) => void;
  deviceApiLevel: number | null;
  session: SessionState;
  now: number;
  onStop: () => void;
  disabled: boolean;
  permissions: ReactNode;
  cli: AndroidCliStatusView | null;
  device: string | null;
  app: string | null;
  mocks: number;
};

export function ViewSwitch({
  value,
  onChange,
  deviceApiLevel,
  session,
  now,
  onStop,
  disabled,
  permissions,
  cli,
  device,
  app,
  mocks,
}: Props) {
  const url = useDashboardUrl();
  const current: Group = url.pathname.startsWith('/reports')
    ? 'Reports'
    : url.pathname.startsWith('/artifacts')
      ? 'Artifacts'
      : 'Live';
  const route = parseReportsUrlState(url.search);
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState<Group>(current);
  const [filter, setFilter] = useState('');
  function arrows(event: KeyboardEvent<HTMLDivElement>) {
    const radios = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>('[role="radio"]'));
    const at = radios.findIndex((radio) => radio === event.target);
    if (at < 0) return;
    if (event.key === ' ') {
      event.preventDefault();
      radios[at]?.click();
      return;
    }
    const offsets: Record<string, number> = {
      ArrowDown: at + 1,
      ArrowRight: at + 1,
      ArrowUp: at - 1,
      ArrowLeft: at - 1,
      Home: 0,
      End: radios.length - 1,
    };
    const index = offsets[event.key];
    if (typeof index !== 'number') return;
    event.preventDefault();
    const next = radios[(index + radios.length) % radios.length]!;
    next.focus();
    // Keep filtered drawer navigation open until Space or Enter.
    if (open) return;
    const mode = VIEW_MODES.find((m) => m.id === next.dataset.view);
    if (mode) onChange(mode.id);
  }
  function items(section: Group, mobile = false) {
    const links =
      section === 'Live'
        ? VIEW_MODES.map((m) => ({
            label: m.id === 'profile' ? 'Performance' : m.id === 'device' ? 'Device & E2E' : m.label,
            icon: icons[m.id],
            href: liveHref(m.id),
            selected: m.id === value,
            mode: m,
          }))
        : section === 'Reports'
          ? REPORTS_MENUS.map((menu) => ({
              label: REPORTS_MENU_LABELS[menu],
              icon: icons[menu],
              href:
                '/reports' +
                serializeReportsUrlState({ ...route, menu, details: false }, url.search) +
                url.hash,
              selected: menu === route.menu,
              mode: null,
            }))
          : [
              {
                label: 'APK Analyzer',
                icon: Package,
                href: '/artifacts/analyze' + url.search + url.hash,
                selected: true,
                mode: null,
              },
            ];
    return (
      <div
        className="rail-group grid grid-cols-1 gap-1 py-3"
        key={section}
        aria-label={section === 'Live' ? 'View' : section}
        role={section === 'Live' ? 'radiogroup' : 'group'}
        onKeyDown={section === 'Live' ? arrows : undefined}
      >
        {!mobile && (
          <span className="rail-section -mx-1 mb-1 text-center text-[9px] font-semibold tracking-[0.025em] text-ink-muted uppercase">
            {section}
          </span>
        )}
        {links
          .filter((link) => !mobile || link.label.toLowerCase().includes(filter.trim().toLowerCase()))
          .map(({ label, icon: Icon, href, selected, mode }) => {
            const active = current === section && selected;
            const item = (
              <a
                key={label}
                className={`rail-item touch-target flex items-center rounded-[10px] no-underline hover:bg-raised hover:text-ink aria-[current=page]:bg-wash aria-[current=page]:text-link ${mobile ? 'h-[52px] justify-start gap-3.5 px-3.5 text-ink' : 'h-[clamp(32px,4.7vh,44px)] justify-center gap-2 text-ink-muted'}`}
                href={href}
                role={mode ? 'radio' : undefined}
                data-view={mode?.id}
                aria-checked={mode ? active : undefined}
                aria-current={active ? 'page' : undefined}
                aria-label={mobile ? label : (mode?.label ?? label)}
                tabIndex={mode && !selected && !mobile ? -1 : 0}
                onClick={(event) => {
                  if (!isPlainClick(event)) return;
                  event.preventDefault();
                  if (mode) onChange(mode.id);
                  else navigate(href);
                  setOpen(false);
                }}
              >
                <Icon size={19} aria-hidden />
                <span className={mobile ? 'rail-label flex-1' : 'rail-label hidden'}>{label}</span>
                {mobile && mode?.id === 'network' && mocks > 0 && (
                  <small className="rounded-md bg-raised px-2 py-0.5 text-xs text-ink-muted">
                    {mocks} {mocks === 1 ? 'mock' : 'mocks'}
                  </small>
                )}
                {mobile && (active ? <Check size={18} /> : <ChevronRight size={16} />)}
              </a>
            );
            return mobile ? (
              item
            ) : (
              <NavigationTooltip key={label} label={label}>
                {item}
              </NavigationTooltip>
            );
          })}
      </div>
    );
  }
  return (
    <nav
      className="workspace-navigation absolute top-2 left-1.5 z-11 lg:relative lg:inset-auto lg:z-2 lg:w-14 lg:flex-none lg:border-r lg:border-divider lg:bg-panel"
      aria-label="Workspaces"
    >
      <div className="desktop-rail [scrollbar-width:none] sticky top-0 hidden h-full max-h-dvh flex-col divide-y divide-divider overflow-y-auto px-[5px] lg:flex">
        {groups.map((g) => items(g))}
        <div className="mt-auto flex flex-col items-center gap-2 py-3">
          {permissions}
          <Help label="Workspace help">
            Use the arrow keys to switch Live views. Reports and Artifacts keep the current recording running.
          </Help>
        </div>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          setGroup(current);
          setFilter('');
        }}
      >
        <DialogTrigger
          className="workspace-menu touch-target flex size-11 items-center justify-center rounded-lg hover:bg-raised lg:hidden"
          aria-label="☰ Workspaces"
        >
          <Menu size={20} />
        </DialogTrigger>
        <DialogContent
          className="mode-drawer data-open:slide-in-from-left data-closed:slide-out-to-left data-open:zoom-in-100 data-closed:zoom-out-100 flex h-dvh max-h-none w-full max-w-full flex-col gap-0 overflow-hidden rounded-none bg-panel p-0 sm:max-w-full"
          showCloseButton={false}
        >
          <div className="drawer-head flex min-h-[72px] items-center justify-between gap-1 border-b border-divider p-2.5 min-[380px]:px-4">
            <DialogTitle className="flex items-center gap-2 text-[17px] font-semibold max-[380px]:text-sm">
              <Activity
                size={30}
                className="rounded-[8px] bg-primary p-1 text-primary-foreground max-[380px]:hidden"
              />
              Lionscope
            </DialogTitle>
            {session.status !== 'idle' && session.status !== 'error' && (
              <div className="record-capsule">
                <StatusPill session={session} now={now} />
                <Button
                  shape="pill"
                  className="session-btn h-11 px-3 max-[380px]:px-2"
                  disabled={disabled}
                  onClick={onStop}
                >
                  ■ Stop
                </Button>
              </div>
            )}
            <DialogClose
              className="flex size-11 items-center justify-center"
              autoFocus
              aria-label="Close navigation"
            >
              <X size={20} />
            </DialogClose>
          </div>
          <div className="drawer-body overflow-auto p-4 text-[16px] leading-normal [&_h2]:text-[11px] [&_h2]:font-semibold [&_h2]:tracking-widest [&_h2]:text-ink-muted [&_h2]:uppercase [&>.rail-group]:mb-5 [&>.rail-group]:border-b [&>.rail-group]:border-divider [&>.rail-group]:pb-5 [&>button]:h-[52px] [&>button]:w-full [&>button]:justify-start [&>button]:gap-3.5 [&>button]:border-none [&>button]:bg-transparent [&>button]:px-3.5 [&>button]:text-[16px]">
            <div className="mode-tabs mb-5 flex rounded-full border border-divider bg-canvas p-0.5">
              {groups.map((g) => (
                <Button
                  shape="pill"
                  variant="ghost"
                  className="h-11 flex-1 text-[15px] aria-pressed:bg-wash aria-pressed:text-link"
                  key={g}
                  aria-pressed={group === g}
                  onClick={() => {
                    setGroup(g);
                    setFilter('');
                  }}
                >
                  {g}
                </Button>
              ))}
            </div>
            <label className="workspace-filter relative mb-5 block">
              <Search className="absolute top-3.5 left-2.5 text-ink-muted" size={18} />
              <Input
                type="search"
                className="h-12 rounded-[9px] bg-canvas pl-9 text-[16px] md:text-[16px]"
                aria-label="Find a workspace"
                placeholder="Find a workspace"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            <h2>{group} workspaces</h2>
            {items(group, true)}
            <h2>Session</h2>
            <div className="drawer-target mb-2.5 flex items-center gap-3.5 border-b border-divider px-3.5 py-5 [overflow-wrap:anywhere]">
              <Smartphone size={19} />
              <div>
                {device ?? 'No device selected'}
                {deviceApiLevel ? ' · API ' + deviceApiLevel : ''}
                <small className="block text-ink-muted">{app ?? 'No app selected'}</small>
              </div>
            </div>
            {permissions}
            <CliPopover status={cli} />
          </div>
        </DialogContent>
      </Dialog>
    </nav>
  );
}
