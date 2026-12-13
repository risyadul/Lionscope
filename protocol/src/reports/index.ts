/**
 * Lionscope Reports schema, bounds, dependency-free validator, and privacy redaction helpers
 * (`@lionscope/protocol/reports`, ADR 0006 §4).
 *
 * Strictly dependency-free (zero `zod` or Node imports) so both the Node server and the browser
 * dashboard can import it under a strict `default-src 'self'` CSP.
 */
export * from './bounds.ts';
export * from './types.ts';
export * from './redaction.ts';
export * from './validator.ts';
