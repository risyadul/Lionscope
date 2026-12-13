import { useSyncExternalStore } from 'react';
import { REPORTS_DARK_TOKENS, REPORTS_LIGHT_TOKENS } from '../styles/tokenDefinitions.ts';
import type { ResolvedReportsTheme } from './theme.ts';

function subscribeThemeAttribute(callback: () => void): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {};
  }
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  return () => observer.disconnect();
}

function getThemeAttributeSnapshot(): string | null {
  return typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-theme');
}

/** Subscribes to `<html data-theme>` mutations so canvas charts always redraw against current CSS variables. */
export function useReportsThemeAttribute(): string | null {
  return useSyncExternalStore(subscribeThemeAttribute, getThemeAttributeSnapshot, () => null);
}

export interface ReportsChartTokens {
  panel: string;
  borderStrong: string;
  divider: string;
  muted: string;
  text: string;
  statusOk: string;
  statusMid: string;
  statusMidBar: string;
  statusSlow: string;
  thresholdMid: string;
  thresholdSlow: string;
  zoneMid: string;
  zoneSlow: string;
  series: string;
  marker: string;
  fontMono: string;
  fontSans: string;
}

function readVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  if (!styles) return fallback;
  const val = styles.getPropertyValue(name).trim();
  return val.length > 0 ? val : fallback;
}

/**
 * Reads live CSS custom property tokens for canvas uPlot drawing, falling back to the
 * verified light/dark palette definitions when running in non-layout environments such as jsdom.
 */
export function readReportsChartTokens(
  element: HTMLElement | null,
  resolvedTheme: ResolvedReportsTheme,
): ReportsChartTokens {
  const defaults = resolvedTheme === 'dark' ? REPORTS_DARK_TOKENS : REPORTS_LIGHT_TOKENS;
  const styles =
    element && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(element)
      : null;

  return {
    panel: readVar(styles, '--r-panel', defaults.panel),
    borderStrong: readVar(styles, '--r-border-strong', defaults['border-strong']),
    divider: readVar(styles, '--r-divider', defaults.divider),
    muted: readVar(styles, '--r-muted', defaults.muted),
    text: readVar(styles, '--r-text', defaults.text),
    statusOk: readVar(styles, '--r-status-ok', defaults['status-ok']),
    statusMid: readVar(styles, '--r-status-mid', defaults['status-mid']),
    statusMidBar: readVar(styles, '--r-status-mid-bar', defaults['status-mid-bar']),
    statusSlow: readVar(styles, '--r-status-slow', defaults['status-slow']),
    thresholdMid: readVar(styles, '--r-threshold-mid', defaults['threshold-mid']),
    thresholdSlow: readVar(styles, '--r-threshold-slow', defaults['threshold-slow']),
    zoneMid: readVar(styles, '--r-zone-mid', defaults['zone-mid']),
    zoneSlow: readVar(styles, '--r-zone-slow', defaults['zone-slow']),
    series: readVar(styles, '--r-series', defaults.series),
    marker: readVar(styles, '--r-marker', defaults.marker),
    fontMono: readVar(styles, '--font-mono', "'IBM Plex Mono', ui-monospace, monospace"),
    fontSans: readVar(styles, '--font-sans', "'IBM Plex Sans', ui-sans-serif, sans-serif"),
  };
}
