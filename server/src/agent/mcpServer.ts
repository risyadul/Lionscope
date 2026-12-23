/** The agent tools as an MCP server (official TypeScript SDK v2), shared by the HTTP endpoint and `lionscope mcp`. */
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { ToolOutcome } from './registry.ts';
import type { AgentTool } from './tool.ts';
import { UNTRUSTED_DESCRIPTION } from './tool.ts';

/** Runs a tool: in this process (callTool) or on the server `lionscope mcp` attached to. */
export type ToolInvoker = (
  name: string,
  args: unknown,
  extra?: { signal?: AbortSignal },
) => Promise<ToolOutcome>;

const READ_INSTRUCTIONS = `Lionscope profiles one Android app over adb (CPU, memory, frames, logcat) and, when the app embeds the Lionscope SDK, its screens, main-thread stalls, StrictMode violations and layout inflation. Call status first: it lists devices, emulators and the session. To profile: list_apps, then start_session. Then read with get_summary (including one headline per recent screen visit) and drill down (get_screen_summary, get_screen_timeline, get_screens, get_stalls, get_strictmode, get_layouts, get_view_tree, get_crashes, search_logcat); windows are the last 1, 5 or 10 minutes. The dashboard shows the same data at the URL status gives. When the user refers to "this element", "the one I selected" or a view they picked, call get_inspector_selection: it returns the element the user selected in the dashboard's Layout Inspector (attributes, the XML layout and line of a view or the Kotlin file and line a composable is called from, owning Fragment, a cropped image of it); select_inspector_node highlights an element for the user (for a node you select yourself, get_inspector_selection returns its structure only). With SDK 0.9.0+ and Lionscope.okHttpInterceptor() in the app's OkHttpClient, get_network lists its HTTP requests (status, timings, sizes, failures), get_network_request shows one with its headers, and wait_for_network waits for a matching request (optionally since a mark label); body texts follow the server Network bodies permission (enabled by default) and client restrictions. list_app_permissions inspects granted/runtime permissions, and wait_for_screen waits until a target screen is active (SDK screen data when linked, else resumed Activity from dumpsys).`;
const DEVICE_INSTRUCTIONS =
  'Device control is enabled: prefer get_ui_tree with tap_element, long_press_element, drag, wait_for, wait_for_idle and scroll_to (exact, element-based) first. For sparse trees try screenshot { annotate: true } then tap { label: "#3" }. If annotated is false, use the plain screenshot with tap { x, y }; pinch performs two-finger zoom over active mirroring (physical devices via scrcpy or emulators via gRPC). For E2E reproduction and verification: open_deep_link launches a validated URI, set_app_permissions grants/revokes runtime permissions for the session target app, clear_app_data resets the target third-party app, and install_apk installs a host .apk file; set_orientation and set_display_options test rotation, dark mode, and font scale and restore original values on stop_session or restore_device_settings; diff_ui_tree, diff_screenshot, and get_notifications verify UI, pixel, and notification changes. inspect_screen takes a Layout Inspector snapshot (with XML layout sources and the call sites of composables when the app embeds the SDK); it replaces the snapshot the user sees, so read get_inspector_selection first when they mean an element they picked. set_view_property changes a View of that snapshot live (visibility, alpha, padding, margins, size, translation, elevation, colors, TextView text and size; SDK 0.9.0+ during a profiling session, the `editable` list of a node says what it accepts) so you can try a layout fix on the running app before editing code; edits are temporary, and revert_view_properties undoes them: revert what you changed when you are done. set_network_mock and clear_network_mocks change what the app receives from the network (made-up responses, timeouts, connection errors) for the running session: tell the user which mocks you set, and clear them when you are done. set_location moves a device (the GPS fix of an emulator, or mock location providers on a physical device with Android 12+) until clear_location: tell the user, and clear it when you are done.';

/** Server instructions; the device tools are only mentioned to a client that has them. */
export function mcpInstructions(deviceControl: boolean): string {
  return [READ_INSTRUCTIONS, ...(deviceControl ? [DEVICE_INSTRUCTIONS] : []), UNTRUSTED_DESCRIPTION].join(
    ' ',
  );
}

/** Streams a client may keep open (`subscriptions/listen`); Lionscope publishes no change events. */
export const MAX_MCP_SUBSCRIPTIONS = 16;

/** The MCP result of a tool outcome: JSON as text plus structuredContent; images as image content. */
export function toCallToolResult(outcome: ToolOutcome): CallToolResult {
  if (!outcome.ok) return { isError: true, content: [{ type: 'text', text: outcome.error }] };
  const text = { type: 'text' as const, text: JSON.stringify(outcome.result) };
  const structured =
    typeof outcome.result === 'object' && outcome.result !== null && !Array.isArray(outcome.result)
      ? { structuredContent: outcome.result as Record<string, unknown> }
      : {};
  const image = outcome.image
    ? [{ type: 'image' as const, data: outcome.image.data, mimeType: outcome.image.mimeType }]
    : [];
  return { content: [...image, text], ...structured };
}

export function createAgentMcpServer(options: {
  version: string;
  tools: readonly AgentTool[];
  deviceControl: boolean;
  invoke: ToolInvoker;
}): McpServer {
  const server = new McpServer(
    { name: 'lionscope', title: 'Lionscope', version: options.version },
    { capabilities: { tools: {} }, instructions: mcpInstructions(options.deviceControl) },
  );
  for (const tool of options.tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: tool.annotations,
      },
      async (args: unknown, ctx) =>
        toCallToolResult(await options.invoke(tool.name, args, { signal: ctx.mcpReq.signal })),
    );
  }
  return server;
}
