/** `capture_system_trace` and `get_system_trace`: Perfetto capture on API 29+ (ADR 0005). */
import { traceOptions } from '../perfetto/androidTrace.ts';
import { z } from 'zod';
import { PerfettoError } from '../perfetto/errors.ts';
import { MAX_CAPTURE_DURATION_MS, MIN_CAPTURE_DURATION_MS } from '../perfetto/traceConfig.ts';
import { activeCaptureView, storedCaptureView, traceProcessorView } from '../perfetto/views.ts';
import { packageInput } from './sessionTools.ts';
import { serialInput } from './statusTools.ts';
import { defineTool, READ_ONLY, ToolError, UNTRUSTED_DESCRIPTION, UNTRUSTED_NOTE } from './tool.ts';
import type { AgentContext, AgentSystemTrace } from './tool.ts';

const NO_SYSTEM_TRACE = 'Perfetto system trace capture is not available on this server instance.';
/** Default bounded duration when `capture_system_trace` is called without `action` or `durationMs`. */
const DEFAULT_TIMED_CAPTURE_MS = 10_000;

function systemTraceOf(ctx: AgentContext): AgentSystemTrace {
  if (!ctx.systemTrace) throw new ToolError(NO_SYSTEM_TRACE);
  return ctx.systemTrace;
}

function wrapPerfettoError(error: unknown): never {
  if (error instanceof PerfettoError) {
    throw new ToolError(`${error.code}: ${error.message}`);
  }
  throw error;
}

export const captureSystemTraceTool = defineTool({
  name: 'capture_system_trace',
  title: 'Capture Perfetto system trace',
  description:
    `Captures a Perfetto system trace on Android 10+ (API 29+) using adb or Android CLI on API 31+ for debuggable or shell-profileable apps. Use compose to enable composition and recomposition. After prepare only launch and duration apply to start. Requires enabled agent device control. Use action "start" to begin a manual capture window (capped at durationMs, default 60000 ms, range ${MIN_CAPTURE_DURATION_MS}–${MAX_CAPTURE_DURATION_MS} ms) and action "stop" to stop, wait for perfetto to exit, pull /data/misc/perfetto-traces/lionscope.pftrace, clean up, and parse; or pass durationMs (without action, or action "capture") to record a timed window in one call. Defaults serial and packageName to the active profiling session. Never sets persist.traced.enable (returns a traced_disabled error with the adb command if traced is off) and never downloads trace_processor_shell automatically (returns parseStatus trace_processor_unconfirmed until the user installs it via \`lionscope trace-processor install\` or sets LIONSCOPE_TRACE_PROCESSOR; stored captures parse lazily on the next get_system_trace read once available). On API 29–30 FrameTimeline is unavailable: jank comes from SDK FrameMetrics with no app-against-system attribution. ` +
    UNTRUSTED_DESCRIPTION,
  access: 'device',
  input: z.object({
    ...traceOptions.shape,
    action: z
      .enum(['prepare', 'start', 'stop', 'capture'])
      .optional()
      .describe(
        'prepare: configure Android CLI before a launch; start: begin capture window; stop: stop active capture and pull; capture (or omitted): timed capture for durationMs.',
      ),
    durationMs: z
      .number()
      .int()
      .min(MIN_CAPTURE_DURATION_MS)
      .max(MAX_CAPTURE_DURATION_MS)
      .optional()
      .describe(`Capture duration cap in ms (${MIN_CAPTURE_DURATION_MS}–${MAX_CAPTURE_DURATION_MS}).`),
    serial: serialInput.optional().describe('Device serial (defaults to the active session device).'),
    packageName: packageInput
      .optional()
      .describe('Target package for atrace_apps (defaults to the active session app).'),
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run({ action, durationMs, serial, packageName, ...options }, ctx) {
    const svc = systemTraceOf(ctx);
    const session = ctx.sessions.getSessionState();

    if (action === 'stop') {
      const targetSerial = svc.resolveStopSerial(serial, session.serial);
      if (!targetSerial) {
        throw new ToolError('no_active_capture: No active system trace capture to stop.');
      }
      try {
        const record = await svc.stopOrCancel(targetSerial, {
          keepSession: options.keepSession,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        if (!record) return { data: { untrusted: UNTRUSTED_NOTE, cancelled: true, serial: targetSerial } };
        const traceProcessor = await svc.traceProcessorStatus();
        return {
          data: {
            untrusted: UNTRUSTED_NOTE,
            capture: storedCaptureView(record),
            traceProcessor: traceProcessorView(traceProcessor),
          },
        };
      } catch (error) {
        wrapPerfettoError(error);
      }
    }

    const targetSerial = serial ?? session.serial;
    const targetPackage = packageName ?? session.packageName;
    if (!targetSerial || !targetPackage) {
      throw new ToolError('Start a profiling session first, or pass both serial and packageName.');
    }
    const targetPid =
      session.serial === targetSerial && session.packageName === targetPackage ? session.pid : null;

    if (action === 'prepare') {
      try {
        const prepared = await svc.prepareCapture(
          { ...options, serial: targetSerial, packageName: targetPackage },
          { ...(ctx.signal ? { signal: ctx.signal } : {}) },
        );
        return { data: { untrusted: UNTRUSTED_NOTE, prepared } };
      } catch (error) {
        wrapPerfettoError(error);
      }
    }
    if (action === 'start') {
      try {
        const active = await svc.startCapture(
          {
            serial: targetSerial,
            packageName: targetPackage,
            pid: targetPid,
            ...options,
            ...(durationMs !== undefined ? { durationMs } : {}),
          },
          { ...(ctx.signal ? { signal: ctx.signal } : {}) },
        );
        const traceProcessor = await svc.traceProcessorStatus();
        return {
          data: {
            untrusted: UNTRUSTED_NOTE,
            capture: activeCaptureView(active),
            traceProcessor: traceProcessorView(traceProcessor),
          },
        };
      } catch (error) {
        wrapPerfettoError(error);
      }
    }

    try {
      const record = await svc.captureForDuration(
        {
          serial: targetSerial,
          packageName: targetPackage,
          pid: targetPid,
          ...options,
          durationMs: durationMs ?? DEFAULT_TIMED_CAPTURE_MS,
        },
        { ...(ctx.signal ? { signal: ctx.signal } : {}) },
      );
      const traceProcessor = await svc.traceProcessorStatus();
      return {
        data: {
          untrusted: UNTRUSTED_NOTE,
          capture: storedCaptureView(record),
          traceProcessor: traceProcessorView(traceProcessor),
        },
      };
    } catch (error) {
      wrapPerfettoError(error);
    }
  },
});

export const getSystemTraceTool = defineTool({
  name: 'get_system_trace',
  title: 'Get Perfetto system trace status',
  description:
    'Reads the status of active and stored Perfetto system trace captures (up to 10 persistent captures, bounded metadata, API-level support verdict, parsed row counts, clock bounds, and trace_processor availability). Pass id for one capture, or omit id to list all captures. Never downloads trace_processor_shell; if trace_processor_shell was installed since capture, the first read lazily parses waiting captures (up to 10 s per capture). ' +
    UNTRUSTED_DESCRIPTION,
  access: 'read',
  input: z.object({
    id: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Specific capture id returned by capture_system_trace.'),
  }),
  annotations: READ_ONLY,
  async run({ id }, ctx) {
    const svc = systemTraceOf(ctx);
    const traceProcessor = await svc.traceProcessorStatus();

    if (id !== undefined) {
      const record = svc.getCapture(id);
      if (!record) {
        throw new ToolError(`No system trace capture with id "${id}".`);
      }
      if (traceProcessor.status === 'ready') {
        await svc.reparsePendingCaptures({
          ids: [id],
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      }
      return {
        data: {
          untrusted: UNTRUSTED_NOTE,
          capture: storedCaptureView(record),
          traceProcessor: traceProcessorView(traceProcessor),
        },
      };
    }

    if (traceProcessor.status === 'ready') {
      await svc.reparsePendingCaptures({
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    }

    return {
      data: {
        untrusted: UNTRUSTED_NOTE,
        capabilities: await svc.android.capabilities(),
        preparedSessions: svc.preparedSessions(),
        activeCaptures: svc.activeCaptures().map(activeCaptureView),
        captures: svc.listCaptures().map(storedCaptureView),
        traceProcessor: traceProcessorView(traceProcessor),
      },
    };
  },
});
