/**
 * Approved Lionscope Reports palette tokens and WCAG AA contrast pairs (ADR 0006 §7, #153).
 *
 * Includes the R5 owner review fixes:
 * 1. Dark-theme graphical and flame pairs raised to >= 3.0:1 UI / >= 4.5:1 text AA contrast.
 * 2. Light "A bit slow" graphical bars (`status-mid-bar`) separated from text (`status-mid`) so
 *    small sparklines and gauge bars read as distinct golden ochre while maintaining >= 3.0:1 AA.
 */

export const REPORTS_LIGHT_TOKENS = {
  bg: '#F3F5F8',
  panel: '#FFFFFF',
  'header-bg': '#FFFFFF',
  inset: '#F6F8FA',
  subtle: '#F1F3F6',
  track: '#EBEEF2',
  control: '#FFFFFF',
  'control-hover-bg': '#F1F4F8',
  'control-hover-border': '#9AA4B2',
  hover: '#F4F6F9',
  selected: '#E7EEFA',
  border: '#D9DEE5',
  divider: '#E5E8ED',
  'border-strong': '#C3CAD4',
  'main-divider': '#E1E5EA',
  text: '#1E2633',
  'text-2': '#3B4554',
  muted: '#596375',
  faint: '#7D8796',
  'text-strong': '#0F1621',
  link: '#1D5BC6',
  'link-hover': '#123F8C',
  focus: '#1D5BC6',
  accent: '#C2650A',
  primary: '#1F5ECF',
  'primary-border': '#1A50B3',
  'on-primary': '#FFFFFF',
  'note-bg': '#FFF5D6',
  'note-text': '#5E4200',
  'note-border': '#EBD08A',
  'badge-measured-bg': '#2B3442',
  'badge-measured-fg': '#FFFFFF',
  'badge-suspected': '#8A5A00',
  'suspected-border': '#D2A84A',
  'chip-slow-bg': '#FDECEA',
  'chip-slow-fg': '#A3201B',
  'chip-slow-border': '#F3B8B2',
  'chip-mid-bg': '#FFF4D1',
  'chip-mid-fg': '#7A4F00',
  'chip-mid-border': '#E8C66A',
  'chip-ok-bg': '#E6EFFD',
  'chip-ok-fg': '#1B4FA8',
  'chip-ok-border': '#B5CCF3',
  'chip-good-bg': '#E5F5EA',
  'chip-good-fg': '#17663A',
  'chip-good-border': '#A9DAB9',
  'status-slow': '#CC2A22',
  'status-mid': '#9A6400',
  'status-mid-bar': '#B87500',
  'status-ok': '#2563C9',
  'status-hot': '#C2410C',
  series: '#2563C9',
  marker: '#9A6400',
  'threshold-mid': '#B0820E',
  'threshold-slow': '#D2463E',
  'zone-mid': 'rgba(154, 100, 0, 0.07)',
  'zone-slow': 'rgba(204, 42, 34, 0.05)',
  'delta-good': '#1A7535',
  'delta-bad': '#C0261E',
  'hatch-a': '#EEF0F3',
  'hatch-b': '#7E8897',
  'flame-hot': '#B93D0E',
  'flame-main': '#2D63B8',
  'flame-other': '#5D6878',
  'flame-text': '#FFFFFF',
  'flame-sep': '#FFFFFF',
} as const;

export type ReportsTokenName = keyof typeof REPORTS_LIGHT_TOKENS;

export const REPORTS_DARK_TOKENS: Record<ReportsTokenName, string> = {
  bg: '#0E1014',
  panel: '#171A20',
  'header-bg': '#13161B',
  inset: '#13161B',
  subtle: '#1B1F26',
  track: '#1F232B',
  control: '#181B21',
  'control-hover-bg': '#20242C',
  'control-hover-border': '#4A5262',
  hover: '#1C2028',
  selected: '#1F2530',
  border: '#262A32',
  divider: '#22262D',
  'border-strong': '#333944',
  'main-divider': '#1F232A',
  text: '#D8DCE3',
  'text-2': '#C2C8D2',
  muted: '#99A1AE',
  faint: '#5C6470',
  'text-strong': '#FFFFFF',
  link: '#8AB8FF',
  'link-hover': '#B9D4FF',
  focus: '#8AB8FF',
  accent: '#F2A93B',
  primary: '#2B5CB8',
  'primary-border': '#3B6FD1',
  'on-primary': '#FFFFFF',
  'note-bg': '#2B2410',
  'note-text': '#F5D78A',
  'note-border': '#4A3D17',
  'badge-measured-bg': '#D8DCE3',
  'badge-measured-fg': '#111317',
  'badge-suspected': '#F5C55A',
  'suspected-border': '#9A7730',
  'chip-slow-bg': '#3A1D1B',
  'chip-slow-fg': '#FF9A8A',
  'chip-slow-border': '#7A3129',
  'chip-mid-bg': '#3A2E14',
  'chip-mid-fg': '#F5C55A',
  'chip-mid-border': '#6E5520',
  'chip-ok-bg': '#18263A',
  'chip-ok-fg': '#9CC3FF',
  'chip-ok-border': '#2D4A72',
  'chip-good-bg': '#163026',
  'chip-good-fg': '#7FD6A8',
  'chip-good-border': '#2B6049',
  'status-slow': '#FF6B5B',
  'status-mid': '#F5C55A',
  'status-mid-bar': '#F5C55A',
  'status-ok': '#6E9BE0',
  'status-hot': '#FF8A5B',
  series: '#6E9BE0',
  marker: '#F5C55A',
  'threshold-mid': '#9A7730',
  'threshold-slow': '#BD4E44',
  'zone-mid': 'rgba(245, 197, 90, 0.07)',
  'zone-slow': 'rgba(255, 107, 91, 0.06)',
  'delta-good': '#7FD6A8',
  'delta-bad': '#FF9A8A',
  'hatch-a': '#262B33',
  'hatch-b': '#6B7688',
  'flame-hot': '#B84626',
  'flame-main': '#3D69AD',
  'flame-other': '#5E6879',
  'flame-text': '#FFFFFF',
  'flame-sep': '#13161B',
};

export type ContrastPair = readonly [
  foreground: ReportsTokenName,
  background: ReportsTokenName,
  minRatio: number,
  description: string,
];

/** Complete WCAG AA foreground/background verification matrix for both light and dark themes. */
export const REPORTS_CONTRAST_PAIRS: readonly ContrastPair[] = [
  ['text', 'bg', 4.5, 'body text on page'],
  ['text', 'panel', 4.5, 'body text on panel'],
  ['text', 'header-bg', 4.5, 'header text'],
  ['text', 'inset', 4.5, 'text on inset cards / var values'],
  ['text', 'subtle', 4.5, 'text on table head / var keys'],
  ['text', 'hover', 4.5, 'text on hovered row'],
  ['text', 'selected', 4.5, 'text on selected row'],
  ['text', 'control', 4.5, 'button text'],
  ['text', 'control-hover-bg', 4.5, 'button text, hover'],
  ['text-2', 'bg', 4.5, 'nav item (inactive) on page'],
  ['text-2', 'panel', 4.5, 'secondary text on panel'],
  ['text-2', 'selected', 4.5, 'secondary text on selected row'],
  ['text-strong', 'selected', 4.5, 'active nav item'],
  ['muted', 'bg', 4.5, 'muted text on page (nav footer)'],
  ['muted', 'panel', 4.5, 'muted text on panel'],
  ['muted', 'header-bg', 4.5, 'muted text in header'],
  ['muted', 'inset', 4.5, 'muted text on inset cards'],
  ['muted', 'subtle', 4.5, 'table head / var keys'],
  ['muted', 'control', 4.5, 'muted label in button'],
  ['muted', 'selected', 4.5, 'muted text on selected row'],
  ['muted', 'hover', 4.5, 'muted text on hovered row'],
  ['faint', 'header-bg', 3.0, 'breadcrumb separators (decorative)'],
  ['link', 'panel', 4.5, 'link / text button'],
  ['link-hover', 'panel', 4.5, 'link hover'],
  ['focus', 'panel', 3.0, 'focus ring vs panel'],
  ['focus', 'header-bg', 3.0, 'focus ring vs header'],
  ['focus', 'bg', 3.0, 'focus ring vs page'],
  ['on-primary', 'primary', 4.5, 'primary button text'],
  ['note-text', 'note-bg', 4.5, 'notice banner'],
  ['badge-measured-fg', 'badge-measured-bg', 4.5, 'MEASURED badge'],
  ['badge-suspected', 'panel', 4.5, 'SUSPECTED badge'],
  ['chip-slow-fg', 'chip-slow-bg', 4.5, 'Slow chip'],
  ['chip-mid-fg', 'chip-mid-bg', 4.5, 'A bit slow chip'],
  ['chip-ok-fg', 'chip-ok-bg', 4.5, 'OK chip'],
  ['chip-good-fg', 'chip-good-bg', 4.5, 'Comparable / Complete / Faster chip'],
  ['status-slow', 'panel', 4.5, 'Slow value text + chart marks'],
  ['status-mid', 'panel', 4.5, 'A bit slow value text + chart marks'],
  ['status-ok', 'panel', 4.5, 'OK value text + chart marks'],
  ['status-hot', 'panel', 4.5, 'hot step value text'],
  ['status-slow', 'track', 3.0, 'Slow gauge bar on track'],
  ['status-mid-bar', 'track', 3.0, 'A bit slow gauge bar on track'],
  ['status-mid-bar', 'panel', 3.0, 'A bit slow sparkline bar on panel'],
  ['status-mid-bar', 'subtle', 3.0, 'A bit slow bar on subtle track'],
  ['status-ok', 'track', 3.0, 'OK gauge bar on track'],
  ['status-hot', 'subtle', 3.0, 'hot timeline bar on track'],
  ['status-ok', 'subtle', 3.0, 'waiting-path bar on track'],
  ['delta-good', 'panel', 4.5, 'Faster delta text'],
  ['delta-bad', 'panel', 4.5, 'Slower delta text'],
  ['series', 'panel', 3.0, 'late-frame / after bars'],
  ['marker', 'panel', 3.0, 'screen-open marker lines'],
  ['threshold-mid', 'panel', 3.0, 'A bit slow threshold line'],
  ['threshold-slow', 'panel', 3.0, 'Slow threshold line'],
  ['hatch-b', 'panel', 3.0, 'hatched before / parallel bars (panel)'],
  ['hatch-b', 'subtle', 3.0, 'hatched parallel bars (waterfall track)'],
  ['accent', 'bg', 3.0, 'active nav indicator'],
  ['accent', 'selected', 3.0, 'selected-row dot'],
  ['accent', 'header-bg', 3.0, 'logo stroke'],
  ['flame-text', 'flame-main', 4.5, 'flame label, main thread'],
  ['flame-text', 'flame-other', 4.5, 'flame label, other threads'],
  ['flame-text', 'flame-hot', 4.5, 'flame label, hot span'],
  ['flame-main', 'inset', 3.0, 'flame bar, main thread'],
  ['flame-other', 'inset', 3.0, 'flame bar, other threads'],
  ['flame-hot', 'inset', 3.0, 'flame bar, hot span'],
];

function linearizeChannel(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, received "${hex}"`);
  }
  const num = Number.parseInt(clean.slice(1), 16);
  const r = linearizeChannel((num >> 16) & 255);
  const g = linearizeChannel((num >> 8) & 255);
  const b = linearizeChannel(num & 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Computes WCAG 2.1 contrast ratio between two `#rrggbb` colors. */
export function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexA);
  const lumB = relativeLuminance(hexB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}
