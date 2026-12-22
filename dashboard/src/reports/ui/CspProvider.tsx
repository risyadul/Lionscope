import type { ReactNode } from 'react';
import { CSPProvider } from '@base-ui/react/csp-provider';

export interface ReportsCspProviderProps {
  children: ReactNode;
}

/**
 * Disables runtime `<style>` tag injection from Base UI primitives so Reports works under
 * Lionscope's strict `style-src 'self'` CSP. Ported from closed PR #144
 * (`origin/feat/report-flame-view`, `dashboard/src/components/flame/FlameView.tsx`).
 */
export function ReportsCspProvider({ children }: ReportsCspProviderProps) {
  return <CSPProvider disableStyleElements>{children}</CSPProvider>;
}
