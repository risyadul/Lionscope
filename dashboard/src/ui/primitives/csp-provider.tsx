import type { ReactNode } from 'react';
import { CSPProvider } from '@base-ui/react/csp-provider';

export interface ReportsCspProviderProps {
  children: ReactNode;
}

/**
 * Disables runtime `<style>` tag injection from Base UI primitives so the dashboard works under
 * Lionscope's strict `style-src 'self'` Content Security Policy.
 */
export function ReportsCspProvider({ children }: ReportsCspProviderProps) {
  return <CSPProvider disableStyleElements>{children}</CSPProvider>;
}
