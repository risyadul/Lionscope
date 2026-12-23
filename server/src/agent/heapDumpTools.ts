import { z } from 'zod';
import { captureInput } from '../heapDumps/heapDumpService.ts';
import { HeapError } from '../heapDumps/heapDumpStore.ts';
import { defineTool, READ_ONLY, ToolError, UNTRUSTED_DESCRIPTION, UNTRUSTED_NOTE } from './tool.ts';

export const captureHeapDumpTool = defineTool({
  name: 'capture_heap_dump',
  title: 'Capture JVM heap dump',
  description:
    'Capture a sensitive raw heap locally. This can pause the app. Requires device control and Android CLI. Defaults to the current device and package, hprof (API 29+), GC enabled and 60 seconds. Perfetto requires API 31+ and skips GC. Returns structural metadata only. ' +
    UNTRUSTED_DESCRIPTION,
  access: 'device',
  input: captureInput,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    if (!ctx.heapDumps) throw new ToolError('Heap capture unavailable.');
    try {
      const capture = await ctx.heapDumps.capture(input, ctx.sessions.getSessionState(), ctx.signal);
      return { data: { untrusted: UNTRUSTED_NOTE, capture } };
    } catch (error) {
      if (error instanceof HeapError) throw new ToolError(error.code + ': ' + error.message);
      throw new ToolError('Heap capture failed.');
    }
  },
});
export const getHeapDumpsTool = defineTool({
  name: 'get_heap_dumps',
  title: 'List JVM heap dumps',
  description:
    'List active heap captures, device readiness and stored structural summaries. Never returns raw heap strings or file paths. ' +
    UNTRUSTED_DESCRIPTION,
  access: 'read',
  input: z.object({}).strict(),
  annotations: READ_ONLY,
  async run(_, ctx) {
    if (!ctx.heapDumps) throw new ToolError('Heap capture unavailable.');
    const result = await ctx.heapDumps.list(ctx.sessions.getSessionState().serial).catch(() => {
      throw new ToolError('Cannot list heap dumps.');
    });
    return { data: { untrusted: UNTRUSTED_NOTE, ...result } };
  },
});
