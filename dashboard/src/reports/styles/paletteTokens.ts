/**
 * Approved Reports console palette definitions, WCAG AA contrast matrix, and OKLab CVD checks
 * for `palette.css` (R11, issue #169).
 */

export const REPORTS_PALETTE_LIGHT = {
  canvas: '#F5F7FA',
  panel: '#FFFFFF',
  raised: '#ECF1F8',
  hover: '#E6ECF4',
  overlay: '#FFFFFF',
  divider: '#DCE2EB',
  'control-line': '#788597',
  'ink-strong': '#161E2C',
  ink: '#232C37',
  'ink-muted': '#4C5B6F',
  accent: '#135AB6',
  'accent-ink': '#FFFFFF',
  'accent-wash': '#E2EDFC',
  slow: '#B22A21',
  'slow-text': '#B22A21',
  'slow-fill': '#B22A21',
  'slow-fill-ink': '#FFFFFF',
  'slow-zone': '#FDF3F2',
  mid: '#AB6F00',
  'mid-text': '#885305',
  ok: '#086C53',
  'ok-text': '#086C53',
  none: '#65738A',
  'data-1': '#084181',
  'data-2': '#707C8E',
  'data-line': '#65738A',
  track: '#ECF1F8',
  grid: '#E8EBEF',
  'brand-dot': '#D7262F',
  db: '#08766F',
  inflate: '#7451B3',
  main: '#8C5B13',
  third: '#A0387C',
} as const;

export type PaletteTokenName = keyof typeof REPORTS_PALETTE_LIGHT;

export const REPORTS_PALETTE_DARK: Record<PaletteTokenName, string> = {
  canvas: '#101216',
  panel: '#171A20',
  raised: '#20252E',
  hover: '#262D37',
  overlay: '#1C2129',
  divider: '#303742',
  'control-line': '#707C8E',
  'ink-strong': '#F2F4FA',
  ink: '#DEDEDE',
  'ink-muted': '#ADB7C7',
  accent: '#86B6FF',
  'accent-ink': '#101216',
  'accent-wash': '#1C2C42',
  slow: '#FF897E',
  'slow-text': '#FF897E',
  'slow-fill': '#FF897E',
  'slow-fill-ink': '#240503',
  'slow-zone': '#2A1E1D',
  mid: '#F4BE57',
  'mid-text': '#F4BE57',
  ok: '#5FD5AE',
  'ok-text': '#5FD5AE',
  none: '#ADB7C7',
  'data-1': '#66E7FF',
  'data-2': '#8996A9',
  'data-line': '#ADB7C7',
  track: '#303742',
  grid: '#303742',
  'brand-dot': '#F0434B',
  db: '#4ED3C2',
  inflate: '#B597FF',
  main: '#E7B570',
  third: '#ED90C5',
};

const ALL_SURFACES: readonly PaletteTokenName[] = ['canvas', 'panel', 'raised', 'hover', 'overlay'];
const PAGE_SURFACES: readonly PaletteTokenName[] = ['canvas', 'panel'];

export type PaletteContrastRule = readonly [
  foreground: PaletteTokenName,
  surfaces: readonly PaletteTokenName[],
  minRatio: number,
];

export const REPORTS_PALETTE_CONTRAST_RULES: readonly PaletteContrastRule[] = [
  ['db', [...PAGE_SURFACES, 'raised'], 4.5],
  ['inflate', [...PAGE_SURFACES, 'raised'], 4.5],
  ['main', [...PAGE_SURFACES, 'raised'], 4.5],
  ['third', [...PAGE_SURFACES, 'raised'], 4.5],
  ['ink-strong', ALL_SURFACES, 4.5],
  ['ink', ALL_SURFACES, 4.5],
  ['ink-muted', ALL_SURFACES, 4.5],
  ['accent', ALL_SURFACES, 4.5],
  ['slow-text', [...PAGE_SURFACES, 'raised', 'overlay'], 4.5],
  ['mid-text', [...PAGE_SURFACES, 'raised', 'overlay'], 4.5],
  ['ok-text', [...PAGE_SURFACES, 'raised', 'overlay'], 4.5],
  ['control-line', [...PAGE_SURFACES, 'raised', 'overlay'], 3.0],
  ['slow', [...PAGE_SURFACES, 'raised', 'hover', 'slow-zone'], 3.0],
  ['mid', [...PAGE_SURFACES, 'raised', 'hover'], 3.0],
  ['ok', [...PAGE_SURFACES, 'raised', 'hover'], 3.0],
  ['none', [...PAGE_SURFACES, 'raised'], 3.0],
  ['data-1', [...PAGE_SURFACES, 'raised'], 3.0],
  ['data-2', [...PAGE_SURFACES, 'raised'], 3.0],
  ['data-line', ['track', 'panel', 'raised'], 3.0],
  ['accent-ink', ['accent'], 4.5],
  ['slow-fill-ink', ['slow-fill'], 4.5],
];

export const REPORTS_PALETTE_DISTINCT_PAIRS: readonly (readonly [PaletteTokenName, PaletteTokenName])[] = [
  ['slow', 'mid'],
  ['slow', 'ok'],
  ['mid', 'ok'],
  ['slow', 'data-1'],
  ['mid', 'data-1'],
  ['accent', 'mid'],
  ['accent', 'slow'],
  ['accent', 'data-1'],
];

export type VisionKind = 'normal' | 'protan' | 'deutan' | 'tritan';

// Machado, Oliveira and Fernandes (2009), severity 1.0, on linear RGB.
const VISION_MATRICES: Readonly<
  Record<VisionKind, readonly [readonly number[], readonly number[], readonly number[]]>
> = {
  normal: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
  tritan: [
    [1.255528, -0.076749, -0.178779],
    [-0.078411, 0.930809, 0.147602],
    [0.004733, 0.691367, 0.3039],
  ],
};

function linearRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim();
  const num = Number.parseInt(clean.slice(1), 16);
  const channel = (shift: number) => {
    const c = ((num >> shift) & 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return [channel(16), channel(8), channel(0)];
}

/** Simulates CVD on linear RGB and converts to OKLab coordinates. */
export function simulateCvd(hex: string, vision: VisionKind): readonly [number, number, number] {
  const rgb = linearRgb(hex);
  const m = VISION_MATRICES[vision];
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const r = clamp(m[0][0]! * rgb[0] + m[0][1]! * rgb[1] + m[0][2]! * rgb[2]);
  const g = clamp(m[1][0]! * rgb[0] + m[1][1]! * rgb[1] + m[1][2]! * rgb[2]);
  const b = clamp(m[2][0]! * rgb[0] + m[2][1]! * rgb[1] + m[2][2]! * rgb[2]);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const mCone = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * mCone - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * mCone + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * mCone - 0.808675766 * s,
  ];
}

/** Euclidean OKLab distance (scaled x100) between two `#rrggbb` colors under `vision`. */
export function oklabDistance(hexA: string, hexB: string, vision: VisionKind): number {
  const labA = simulateCvd(hexA, vision);
  const labB = simulateCvd(hexB, vision);
  return 100 * Math.hypot(labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]);
}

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
