export interface ProfilerChunkLike {
  type: string;
  fileName: string;
  moduleIds?: readonly string[];
  modules?: Record<string, unknown>;
}

export interface ProfilerBuildOutputLike {
  output?: readonly ProfilerChunkLike[];
}

export type ProfilerBuildResultLike = ProfilerBuildOutputLike | readonly ProfilerBuildOutputLike[];

export interface ForbiddenProfilerModuleViolation {
  chunk: string;
  rule: string;
  moduleId: string;
}

export declare const FORBIDDEN_PROFILER_MODULES: ReadonlyArray<{
  readonly name: string;
  readonly pattern: RegExp;
}>;

export declare function findForbiddenProfilerModules(
  buildResult: ProfilerBuildResultLike,
  reportsSrcDir?: string,
): ForbiddenProfilerModuleViolation[];

export declare function assertProfilerChunksClean(
  buildResult: ProfilerBuildResultLike,
  reportsSrcDir?: string,
): void;
