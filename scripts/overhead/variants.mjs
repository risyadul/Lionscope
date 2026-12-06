/**
 * Sample app overhead build types, package IDs, and screen mappings (ADR 0005).
 */

export const SAMPLE_APP_BASE_ID = 'io.github.risyadul.lionscope.sample';
export const SAMPLE_ACTIVITY_PACKAGE = 'io.github.risyadul.lionscope.sample';
export const DEFAULT_LOG_TAG = 'LionscopeOverhead';
export const DEFAULT_SCREENS = ['MainActivity', 'ComposeShopActivity'];

export const SAMPLE_VARIANTS = {
  noop: {
    id: 'noop',
    buildType: 'overheadNoop',
    gradleTask: ':sample:assembleOverheadNoop',
    gradleProps: [],
    apkRelPath: 'android-sdk/sample/build/outputs/apk/overheadNoop/sample-overheadNoop.apk',
    pkg: `${SAMPLE_APP_BASE_ID}.overhead.noop`,
    scope: null,
    expectProbes: false,
    label: 'no SDK, uninstrumented',
  },
  plain: {
    id: 'plain',
    buildType: 'overheadPlain',
    gradleTask: ':sample:assembleOverheadPlain',
    gradleProps: [],
    apkRelPath: 'android-sdk/sample/build/outputs/apk/overheadPlain/sample-overheadPlain.apk',
    pkg: `${SAMPLE_APP_BASE_ID}.overhead.plain`,
    scope: null,
    expectProbes: false,
    label: 'SDK, probes off',
  },
  extended: {
    id: 'extended',
    buildType: 'overheadExtended',
    gradleTask: ':sample:assembleOverheadExtended',
    gradleProps: ['-PsampleLionscopeScope=extended'],
    apkRelPath: 'android-sdk/sample/build/outputs/apk/overheadExtended/sample-overheadExtended.apk',
    pkg: `${SAMPLE_APP_BASE_ID}.overhead.extended`,
    scope: 'extended',
    expectProbes: true,
    label: 'extended scope',
  },
  boundary: {
    id: 'boundary',
    buildType: 'overheadBoundary',
    gradleTask: ':sample:assembleOverheadBoundary',
    gradleProps: ['-PsampleLionscopeScope=boundary'],
    apkRelPath: 'android-sdk/sample/build/outputs/apk/overheadBoundary/sample-overheadBoundary.apk',
    pkg: `${SAMPLE_APP_BASE_ID}.overhead.boundary`,
    scope: 'boundary',
    expectProbes: true,
    label: 'boundary scope',
  },
  all: {
    id: 'all',
    buildType: 'overheadAll',
    gradleTask: ':sample:assembleOverheadAll',
    gradleProps: ['-PsampleLionscopeScope=all'],
    apkRelPath: 'android-sdk/sample/build/outputs/apk/overheadAll/sample-overheadAll.apk',
    pkg: `${SAMPLE_APP_BASE_ID}.overhead.all`,
    scope: 'all',
    expectProbes: true,
    label: 'all scope',
  },
};

export const SPIKE_VARIANT_ORDER = ['p', 'a0', 'a', 'e', 'b'];
export const SPIKE_VARIANT_NAMES = {
  p: 'plain',
  a0: 'all deps, recorder off',
  a: 'all deps, agreed skip',
  e: 'all deps, extended skip',
  b: 'boundary',
};
export const SPIKE_COMPARISON_PAIRS = [
  ['a0', 'p'],
  ['a', 'p'],
  ['e', 'p'],
  ['b', 'p'],
  ['a', 'a0'],
  ['b', 'a'],
  ['b', 'e'],
  ['e', 'a'],
];

export const BUILTIN_PHASES = {
  // Spike screens (docs/verification/data/timeline-spike-2026-12-04/)
  ListActivity: ['app0', 'act', 'content', 'net', 'db', 'adapter', 'img1', 'ready'],
  ComposeActivity: ['app0', 'act', 'composed', 'net', 'db', 'ready'],
  // Sample screens (android-sdk/sample/)
  MainActivity: ['app0', 'app1', 'act', 'content', 'fragment', 'ready'],
  ComposeShopActivity: ['app0', 'app1', 'act', 'composed', 'ready'],
};

export function getSampleVariant(name) {
  const key = String(name).trim().toLowerCase();
  const variant = SAMPLE_VARIANTS[key];
  if (!variant) {
    throw new Error(
      `Unknown sample scope '${name}': expected one of ${Object.keys(SAMPLE_VARIANTS).join(', ')}.`,
    );
  }
  return variant;
}

/**
 * Parses a comma-separated variant list such as:
 * - `plain,extended` (resolved via SAMPLE_VARIANTS)
 * - `plain=io.github.risyadul.lionscope.sample.overhead.plain,candidate=io.github.risyadul.lionscope.sample.overhead.plain`
 */
export const VALID_SCREEN_RE = /^[\w.$/]+$/;
export const VALID_PACKAGE_RE = /^[A-Za-z0-9_.]+$/;
export const VALID_ID_RE = /^[A-Za-z0-9_.-]+$/;

export function parseIntOption(
  name,
  raw,
  { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {},
) {
  const text = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`Invalid value for ${name}: '${raw}' (expected an integer).`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Value for ${name} out of range: ${value} (expected ${min}..${max}).`);
  }
  return value;
}

export function parseNumberOption(
  name,
  raw,
  { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = {},
) {
  const text = String(raw ?? '').trim();
  if (text.length === 0) {
    throw new Error(`Invalid value for ${name}: '' (expected a finite number).`);
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Value for ${name} out of range: '${raw}' (expected finite number in [${min}, ${max}]).`);
  }
  return value;
}

export function validateScreenName(screen) {
  const trimmed = String(screen ?? '').trim();
  if (!trimmed || !VALID_SCREEN_RE.test(trimmed)) {
    throw new Error(
      `Invalid screen name '${screen}': must match ${VALID_SCREEN_RE} (letters, digits, '_', '.', '$', '/').`,
    );
  }
  return trimmed;
}

export function validateTag(tag) {
  const trimmed = String(tag ?? '').trim();
  if (!trimmed || !VALID_ID_RE.test(trimmed)) {
    throw new Error(`Invalid logcat tag '${tag}': must match ${VALID_ID_RE}.`);
  }
  return trimmed;
}

export function parseVariantSpecs(raw) {
  const entries = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error('At least one variant must be specified.');
  }
  const seen = new Set();
  return entries.map((entry) => {
    let id;
    let pkg;
    let label;
    const eq = entry.indexOf('=');
    if (eq >= 0) {
      id = entry.slice(0, eq).trim();
      pkg = entry.slice(eq + 1).trim();
      if (!id || !pkg) {
        throw new Error(`Invalid variant spec '${entry}': expected '<id>=<packageName>'.`);
      }
      if (!VALID_ID_RE.test(id)) {
        throw new Error(`Invalid variant id '${id}': must match ${VALID_ID_RE}.`);
      }
      if (!VALID_PACKAGE_RE.test(pkg)) {
        throw new Error(`Invalid Android package name '${pkg}': must match ${VALID_PACKAGE_RE}.`);
      }
      label = SAMPLE_VARIANTS[id]?.label ?? id;
    } else {
      const preset = getSampleVariant(entry);
      id = preset.id;
      pkg = preset.pkg;
      label = preset.label;
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate variant id '${id}'.`);
    }
    seen.add(id);
    return { id, pkg, label };
  });
}

export function resolveComponent(pkg, screen, activityPackage = SAMPLE_ACTIVITY_PACKAGE) {
  const validScreen = validateScreenName(screen);
  if (!VALID_PACKAGE_RE.test(pkg)) {
    throw new Error(`Invalid Android package name '${pkg}': must match ${VALID_PACKAGE_RE}.`);
  }
  if (validScreen.includes('/')) return validScreen;
  if (validScreen.startsWith('.') || validScreen.includes('.')) return `${pkg}/${validScreen}`;
  return `${pkg}/${activityPackage}.${validScreen}`;
}

export function defaultRoundsForSdk(sdk) {
  return String(sdk).trim() === '28' ? 32 : 80;
}

export function isGatedSdk(sdk) {
  return String(sdk).trim() !== '28';
}
