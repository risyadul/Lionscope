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
import { Dialog, DialogContent, DialogTitle, DialogTrigger, DialogClose } from '../../ui/primitives/index.ts';
import { StatusPill } from './SessionControls.tsx';
import { CliPopover } from './Commands.tsx';
import './shell.css';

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
    // Activating a view can open a modal mirror. Defer it until Space or Enter in the drawer.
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
        className="rail-group"
        key={section}
        aria-label={section === 'Live' ? 'View' : section}
        role={section === 'Live' ? 'radiogroup' : 'group'}
        onKeyDown={section === 'Live' ? arrows : undefined}
      >
        {links
          .filter((link) => !mobile || link.label.toLowerCase().includes(filter.trim().toLowerCase()))
          .map(({ label, icon: Icon, href, selected, mode }) => {
            const active = current === section && selected;
            return (
              <a
                key={label}
                className="rail-item touch-target"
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
                <span className="rail-label">{label}</span>
                {mobile && mode?.id === 'network' && mocks > 0 && (
                  <small>
                    {mocks} {mocks === 1 ? 'mock' : 'mocks'}
                  </small>
                )}
                {mobile && (active ? <Check size={18} /> : <ChevronRight size={16} />)}
              </a>
            );
          })}
      </div>
    );
  }
  return (
    <nav className="workspace-navigation" aria-label="Workspaces">
      <div className="desktop-rail">{groups.map((g) => items(g))}</div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          setGroup(current);
          setFilter('');
        }}
      >
        <DialogTrigger className="workspace-menu btn touch-target" aria-label="☰ Workspaces">
          <Menu size={20} />
        </DialogTrigger>
        <DialogContent className="mode-drawer" showCloseButton={false}>
          <div className="drawer-head">
            <DialogTitle>
              <Activity size={28} />
              Lionscope
            </DialogTitle>
            {session.status !== 'idle' && session.status !== 'error' && (
              <div className="record-capsule">
                <StatusPill session={session} now={now} />
                <button className="btn session-btn" disabled={disabled} onClick={onStop}>
                  ■ Stop
                </button>
              </div>
            )}
            <DialogClose autoFocus aria-label="Close navigation">
              <X size={20} />
            </DialogClose>
          </div>
          <div className="drawer-body">
            <div className="mode-tabs">
              {groups.map((g) => (
                <button
                  key={g}
                  aria-pressed={group === g}
                  onClick={() => {
                    setGroup(g);
                    setFilter('');
                  }}
                >
                  {g}
                </button>
              ))}
            </div>
            <label className="workspace-filter">
              <Search size={18} />
              <input
                type="search"
                aria-label="Find a workspace"
                placeholder="Find a workspace"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            <h2>{group} workspaces</h2>
            {items(group, true)}
            <h2>Session</h2>
            <div className="drawer-target">
              <Smartphone size={19} />
              <div>
                {device ?? 'No device selected'}
                {session.sdk?.apiLevel ? ' · API ' + session.sdk.apiLevel : ''}
                <small>{app ?? 'No app selected'}</small>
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
