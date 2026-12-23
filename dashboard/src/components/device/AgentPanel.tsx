import { CopyButton } from '../stalls/CopyButton.tsx';

/** The one-client opt-in from docs/agents.md's "Letting an agent operate the device". */
export const AGENT_DEVICE_COMMAND = 'claude mcp add lionscope -- npx -y lionscope mcp --allow-device-control';
export const AGENTS_DOCS_URL = 'https://github.com/risyadul/Lionscope/blob/main/docs/agents.md';

/** Beside the device in the Device view: how to let an AI agent operate it, and what to keep in mind. */
export function AgentPanel() {
  return (
    <section className="device-card agent-panel" aria-labelledby="agent-panel-title">
      <h2 id="agent-panel-title">MCP / Agent</h2>
      <code>{AGENT_DEVICE_COMMAND}</code>
      <CopyButton text={() => AGENT_DEVICE_COMMAND} label="Copy" ariaLabel="Copy the command" />
      <p>
        Grants this client full device control. Use a test device.{' '}
        <a href={AGENTS_DOCS_URL} target="_blank" rel="noopener noreferrer">
          Use with AI agents
        </a>
      </p>
    </section>
  );
}
