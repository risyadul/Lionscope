/**
 * Guards the Live Profiler Vite build against pulling in standalone `/reports` modules or heavy
 * Reports UI dependency scopes (`@base-ui/*`, `@tanstack/*`, `@floating-ui/*`, `lucide-react`).
 */

function normalizeModuleId(rawId) {
  return rawId.replace(/^\0+/, '').split(/[?#]/, 1)[0].replaceAll('\\', '/');
}

function buildReportsSrcRegex(reportsSrcDir) {
  if (reportsSrcDir) {
    const normalizedDir = normalizeModuleId(reportsSrcDir).replace(/\/+$/, '');
    const escaped = normalizedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^${escaped}/|(?:^|/)dashboard/src/reports/)`);
  }
  return /(?:^|\/)dashboard\/src\/reports\//;
}

export const FORBIDDEN_PROFILER_MODULES = [
  { name: 'dashboard/src/reports/', pattern: /(?:^|\/)dashboard\/src\/reports\// },
  { name: '@base-ui/*', pattern: /(?:^|\/)node_modules\/@base-ui\/[^/]+(?:\/|$)/ },
  { name: '@tanstack/*', pattern: /(?:^|\/)node_modules\/@tanstack\/[^/]+(?:\/|$)/ },
  { name: '@floating-ui/*', pattern: /(?:^|\/)node_modules\/@floating-ui\/[^/]+(?:\/|$)/ },
  { name: 'lucide-react', pattern: /(?:^|\/)node_modules\/lucide-react(?:\/|$)/ },
  { name: 'class-variance-authority', pattern: /(?:^|\/)node_modules\/class-variance-authority(?:\/|$)/ },
  { name: 'clsx', pattern: /(?:^|\/)node_modules\/clsx(?:\/|$)/ },
  { name: 'tailwind-merge', pattern: /(?:^|\/)node_modules\/tailwind-merge(?:\/|$)/ },
  { name: 'tailwindcss', pattern: /(?:^|\/)node_modules\/tailwindcss(?:\/|$)/ },
  { name: 'tw-animate-css', pattern: /(?:^|\/)node_modules\/tw-animate-css(?:\/|$)/ },
];

/**
 * Inspects every chunk (entry and lazy) produced by Vite pass 1 and returns any forbidden module matches.
 */
export function findForbiddenProfilerModules(buildResult, reportsSrcDir) {
  const outputs = Array.isArray(buildResult) ? buildResult : [buildResult];
  const reportsRegex = buildReportsSrcRegex(reportsSrcDir);
  const rules = [
    { name: 'dashboard/src/reports/', pattern: reportsRegex },
    ...FORBIDDEN_PROFILER_MODULES.slice(1),
  ];

  const violations = [];
  for (const bundle of outputs) {
    if (!bundle || !Array.isArray(bundle.output)) continue;
    for (const item of bundle.output) {
      if (!item || item.type !== 'chunk') continue;
      const chunkModules = new Set([
        ...(Array.isArray(item.moduleIds) ? item.moduleIds : []),
        ...(item.modules && typeof item.modules === 'object' ? Object.keys(item.modules) : []),
      ]);
      for (const rawId of chunkModules) {
        const normalizedId = normalizeModuleId(rawId);
        for (const rule of rules) {
          if (rule.pattern.test(normalizedId)) {
            violations.push({
              chunk: item.fileName,
              rule: rule.name,
              moduleId: normalizedId,
            });
          }
        }
      }
    }
  }
  return violations;
}

/**
 * Throws if any Live Profiler chunk includes modules from Reports or Reports UI libraries.
 */
export function assertProfilerChunksClean(buildResult, reportsSrcDir) {
  const violations = findForbiddenProfilerModules(buildResult, reportsSrcDir);
  if (violations.length === 0) return;

  const previewLimit = 20;
  const lines = violations.slice(0, previewLimit).map((v) => `  - ${v.chunk} <- [${v.rule}] ${v.moduleId}`);
  const extra = violations.length > previewLimit ? `\n  ...and ${violations.length - previewLimit} more` : '';
  throw new Error(
    `Profiler build included ${violations.length} forbidden module(s):\n${lines.join('\n')}${extra}`,
  );
}
