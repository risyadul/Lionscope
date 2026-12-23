import type { ReactNode } from 'react';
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
import { Sun, Moon, Contrast } from 'lucide-react';
import { Help } from '../../ui/console/Help.tsx';
import { REPORTS_THEME_LABELS, nextReportsThemeMode, type useReportsTheme } from '../../ui/lib/theme.ts';
import { CliPopover, InstallPopover } from './Commands.tsx';
import './topbar.css';
import './shell.css';

type Props = {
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
  /** Opens the device drawer on narrow screens. */
  deviceToggle: ReactNode;
  /** Profiler · Inspector · Device, beside the server link. */
  viewSwitch: ReactNode;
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
  deviceToggle,
  viewSwitch,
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
  return (
    <header className="topbar">
      <div className="topbar-brand" title={serverVersion ? 'Lionscope v' + serverVersion : 'Lionscope'}>
        <BrandMark />
      </div>
      <div className="topbar-controls">
        {deviceToggle}
        <DevicePicker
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
        <InstallPopover
          key={serial}
          serial={serial}
          enabled={deviceControl && !isOffline}
          delta={!!androidCli?.capabilities.deltaInstall}
        />
        <div className="topbar-session">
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
          <SdkStatus sdk={session.sdk} linkError={sdkLinkError} isSessionActive={isSessionActive} />
          {mocksIndicator}
        </div>
      </div>
      {viewSwitch}
      <CliPopover status={androidCli} />
      {permissionsAction}
      <Help label="Help">
        Select a device and app, then start recording. Open Reports to review saved sessions without stopping
        Live.
      </Help>
      {theme && (
        <button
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
          {theme.mode === 'system' ? (
            <Contrast size={17} />
          ) : theme.mode === 'dark' ? (
            <Moon size={17} />
          ) : (
            <Sun size={17} />
          )}
        </button>
      )}
      <div
        aria-label={connection === 'open' ? 'Connected' : 'Offline'}
        className="topbar-link"
        data-state={connection}
        title={`Server connection: ${connection}`}
      >
        <span className="link-dot" aria-hidden="true" />
        <span className="link-label">{connection === 'open' ? 'Connected' : 'Offline'}</span>
      </div>
    </header>
  );
}
