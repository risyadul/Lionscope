import { z } from 'zod';
import { ANALYSIS_MODES, ARTIFACT_TYPES, parseArtifactSummary } from '@lionscope/protocol/artifact-analysis';

export {
  cleanLabel,
  nonNegativeInt64,
  offlineNote,
  parseAnalysis,
  type AnalysisMode,
  type ArtifactAnalysisSummary,
} from '@lionscope/protocol/artifact-analysis';

export const analysisMode = z.enum(ANALYSIS_MODES);
export const artifactType = z.enum(ARTIFACT_TYPES);
export const summarySchema = z.unknown().transform((value, ctx) => {
  try {
    return parseArtifactSummary(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Invalid artifact analysis' });
    return z.NEVER;
  }
});
