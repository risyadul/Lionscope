import { useState, type ReactNode } from 'react';
import type {
  AndroidCliStatusView,
  AppInfo,
  DeviceInfo,
  EmulatorInfo,
  SessionState,
} from '@lionscope/protocol/wire';
import type { PendingPublicTcpip } from '../../hooks/useWirelessActions.ts';
import type { ConnectionStatus } from '../../lib/store.ts';
import { BrandMark } from '../brand/BrandMark.tsx';
import { AppCombobox } from './AppCombobox.tsx';
import { DevicePicker } from './DevicePicker.tsx';
import { SdkStatus } from './SdkStatus.tsx';
import { SessionButton, StatusPill } from './SessionControls.tsx';
import { Sun, Moon, ChevronDown, Package } from 'lucide-react';
import { Help } from '../../ui/console/Help.tsx';
import { REPORTS_THEME_LABELS, nextReportsThemeMode, type useReportsTheme } from '../../ui/lib/theme.ts';
import { CliPopover, InstallPopover } from './Commands.tsx';
import { Button, PopoverTrigger } from '../../ui/primitives/index.ts';
import { deviceName, isReady } from '../../lib/devices.ts';
import { emulatorLabel } from '../../lib/emulators.ts';
import './topbar.css';

type Props = {
  artifacts?: boolean;
  theme?: ReturnType<typeof useReportsTheme>;
  deviceControl?: boolean;
  androidCli?: AndroidCliStatusView | null;
  connection: ConnectionStatus;
  serverVersion: string | null;
  devices: readonly DeviceInfo[] | null;
  emulators: readonly EmulatorInfo[] | null;
  serial: string | null;
  /** The AVD behind the selection (also while it is off). */
  emulator: EmulatorInfo | null;
  onSerialChange: (serial: string) => void;
  onAvdChange: (avdName: string) => void;
  /** Boot / Shut down beside the device picker. */
  emulatorActions: ReactNode;

  /** "N mocks active", after the SDK pill (every view), while enabled mock rules exist. */
  mocksIndicator?: ReactNode;
  permissionsAction?: ReactNode;
  onRefreshDevices: () => void;
  onOpenWireless?: () => void;
  onDisconnectWireless?: (serial: string) => void;
  isDisconnectingWireless?: boolean;
  onSwitchToWifi?: (serial: string) => void;
  isSwitchingToWifi?: boolean;
  pendingPublicTcpip?: PendingPublicTcpip | null;
  onConfirmPublicTcpip?: (serial: string, port: number, confirmationId: string, target: string) => void;
  onCancelPublicTcpip?: () => void;
  apps: readonly AppInfo[] | null;
  packageName: string | null;
  onPackageChange: (packageName: string) => void;
  onRequestApps: () => void;
  deviceApiLevel: number | null;
  session: SessionState;
  /** Sticky `adb reverse` failure for the SDK port, if any. */
  sdkLinkError: string | null;
  isSessionActive: boolean;
  canStart: boolean;
  startHint: string | null;
  isPending: boolean;
  onStart: () => void;
  onStop: () => void;
  now: number;
};

export function TopBar({
  artifacts = false,
  theme,
  deviceControl = false,
  androidCli = null,
  connection,
  serverVersion,
  devices,
  emulators,
  serial,
  emulator,
  onSerialChange,
  onAvdChange,
  emulatorActions,

  mocksIndicator,
  permissionsAction,
  onRefreshDevices,
  onOpenWireless,
  onDisconnectWireless,
  isDisconnectingWireless = false,
  onSwitchToWifi,
  isSwitchingToWifi = false,
  pendingPublicTcpip = null,
  onConfirmPublicTcpip,
  onCancelPublicTcpip,
  apps,
  packageName,
  onPackageChange,
  onRequestApps,
  deviceApiLevel,
  session,
  sdkLinkError,
  isSessionActive,
  canStart,
  startHint,
  isPending,
  onStart,
  onStop,
  now,
}: Props) {
  const isOffline = connection !== 'open';
  const appDisabledReason = isOffline
    ? 'Offline — waiting for the server'
    : isSessionActive
      ? 'Stop the session to change app'
      : serial === null
        ? emulator !== null
          ? 'Boot the emulator first'
          : 'Select a device first'
        : undefined;

  const [expanded, setExpanded] = useState(false);
  const device = devices?.find((d) => d.serial === serial);
  const name = emulator ? emulatorLabel(emulator) : device ? deviceName(device) : (serial ?? 'Select device');
  const brand = (
    <>
      <BrandMark />
      <span
        className="topbar-link absolute bottom-0 left-5 size-2 rounded-full ring-2 ring-canvas bg-ink-muted data-[state=open]:bg-ok"
        data-state={connection}
        role="img"
        aria-label={isOffline ? 'Offline' : 'Connected'}
        title={'Server connection: ' + connection}
      />
    </>
  );
  return (
    <header
      className="topbar flex min-w-0 shrink-0 flex-wrap items-center gap-2 bg-canvas py-2 pr-3 pl-14 text-sm tabular-nums lg:flex-nowrap lg:gap-3 lg:px-4 lg:pt-4 xl:gap-5"
      data-expanded={expanded}
    >
      <div
        className="topbar-brand relative hidden shrink-0 lg:block"
        title={serverVersion ? 'Lionscope v' + serverVersion : 'Lionscope'}
      >
        {brand}
      </div>
      <button
        type="button"
        className="mobile-session relative mr-auto flex min-h-11 items-center gap-1 lg:hidden"
        aria-expanded={expanded}
        aria-label="Lionscope session controls"
        onClick={() => setExpanded(!expanded)}
      >
        {brand}
        <ChevronDown size={14} />
      </button>
      <div className="session-options order-last flex w-full min-w-0 flex-wrap items-center gap-3 lg:contents">
        {artifacts ? (
          <div className="flex items-center gap-3 rounded-full border border-divider bg-raised px-4 py-2">
            <Package size={16} />
            Local files<span className="border-l border-divider pl-3 text-ink-muted">No device required</span>
          </div>
        ) : (
          <div className="target-picker flex min-w-0 flex-1 items-center rounded-full border border-divider bg-raised px-3 lg:max-w-[410px]">
            <DevicePicker
              trigger={
                <PopoverTrigger
                  className="device-trigger flex min-h-9 min-w-0 max-w-[48%] items-center gap-2 pr-2 font-medium"
                  title={name}
                  aria-label="Devices and emulators"
                >
                  <span
                    className={
                      device && isReady(device)
                        ? 'size-2 shrink-0 rounded-full bg-ok'
                        : 'size-2 shrink-0 rounded-full bg-ink-muted'
                    }
                  />
                  <span className="truncate">
                    {name}
                    {deviceApiLevel ? ' · API ' + deviceApiLevel : ''}
                  </span>
                  <ChevronDown className="shrink-0" size={14} />
                </PopoverTrigger>
              }
              devices={devices}
              emulators={emulators}
              value={serial}
              emulator={emulator}
              onChange={onSerialChange}
              onAvdChange={onAvdChange}
              onRefresh={onRefreshDevices}
              onOpenWireless={onOpenWireless}
              onDisconnectWireless={onDisconnectWireless}
              isDisconnecting={isDisconnectingWireless}
              onSwitchToWifi={onSwitchToWifi}
              isSwitchingToWifi={isSwitchingToWifi}
              pendingPublicTcpip={pendingPublicTcpip}
              onConfirmPublicTcpip={onConfirmPublicTcpip}
              onCancelPublicTcpip={onCancelPublicTcpip}
              isLocked={isSessionActive}
              isOffline={isOffline}
              actions={emulatorActions}
            />

            <AppCombobox
              apps={apps}
              value={packageName}
              onChange={onPackageChange}
              onOpen={onRequestApps}
              isDisabled={serial === null || isSessionActive || isOffline}
              disabledReason={appDisabledReason}
            />
          </div>
        )}
      </div>
      {(!artifacts || isSessionActive) && (
        <div className="record-capsule">
          <StatusPill session={session} now={now} />
          <SessionButton
            isActive={isSessionActive}
            canStart={canStart}
            startHint={startHint}
            isPending={isPending}
            isOffline={isOffline}
            onStart={onStart}
            onStop={onStop}
          />
        </div>
      )}
      <div className="session-options order-last flex w-full flex-wrap items-center gap-3 lg:order-none lg:ml-auto lg:w-auto lg:flex-nowrap xl:gap-5">
        {artifacts ? (
          <span className="text-ink-muted">Offline ready</span>
        ) : (
          <>
            {isSessionActive && session.sdk ? (
              <SdkStatus sdk={session.sdk} linkError={sdkLinkError} isSessionActive={isSessionActive} />
            ) : (
              <span className="text-ink-muted">No SDK</span>
            )}
            {mocksIndicator}
            <InstallPopover
              key={serial}
              serial={serial}
              enabled={deviceControl && !isOffline}
              delta={!!androidCli?.capabilities.deltaInstall}
            />
          </>
        )}

        <CliPopover status={androidCli} />
        <div className="flex items-center gap-1 border-l border-divider pl-2">
          <Help label="Help">
            Select a device and app, then start recording. Open Reports to review saved sessions without
            stopping Live.
          </Help>
          {permissionsAction}
        </div>
      </div>
      {theme && (
        <Button
          size="icon"
          variant="ghost"
          className="theme-trigger touch-target"
          onClick={theme.cycleTheme}
          aria-label={
            'Color theme: ' +
            REPORTS_THEME_LABELS[theme.mode] +
            '. Switch to ' +
            REPORTS_THEME_LABELS[nextReportsThemeMode(theme.mode)]
          }
          title={REPORTS_THEME_LABELS[theme.mode]}
        >
          {theme.resolved === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
        </Button>
      )}
    </header>
  );
}
