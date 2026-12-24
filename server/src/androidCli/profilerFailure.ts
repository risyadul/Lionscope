// Never forward CLI diagnostics. Both streams may include local paths and command arguments.
export const profilerPackHint =
  'Android CLI may still need its first-use profiler pack. Check your connection and retry once the download finishes.';

export function isProfilerSetupFailure(error: unknown) {
  return (
    error instanceof Error &&
    /\b(?:timed?\s*out|etimedout)\b|(?:download|fetch)\w*[^\n]{0,160}profiler|profiler[^\n]{0,160}(?:download|fetch)/i.test(
      error.message,
    )
  );
}
