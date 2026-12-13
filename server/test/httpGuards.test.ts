import { describe, expect, it } from 'vitest';
import {
  isAgentHost as agentIsAgentHost,
  isJsonContentType as agentIsJsonContentType,
} from '../src/agent/http.ts';
import { isAgentHost, isAllowedHost, isAllowedOrigin, isJsonContentType } from '../src/http/httpGuards.ts';
import {
  isAllowedHost as gatewayIsAllowedHost,
  isAllowedOrigin as gatewayIsAllowedOrigin,
} from '../src/http/wsGateway.ts';

describe('shared HTTP & WebSocket loopback guards', () => {
  it('validates loopback hosts with or without strict port matching', () => {
    expect(isAllowedHost('localhost:8701')).toBe(true);
    expect(isAllowedHost('127.0.0.1:4178')).toBe(true);
    expect(isAllowedHost('[::1]:8701')).toBe(true);
    expect(isAllowedHost('localhost')).toBe(true);
    expect(isAllowedHost(undefined)).toBe(false);
    expect(isAllowedHost('example.com:8701')).toBe(false);
    expect(isAllowedHost('not a host')).toBe(false);

    expect(isAgentHost('127.0.0.1:8701', 8701)).toBe(true);
    expect(isAgentHost('localhost:8701', 8701)).toBe(true);
    expect(isAgentHost('[::1]:8701', 8701)).toBe(true);
    expect(isAgentHost('127.0.0.1:8702', 8701)).toBe(false);
    expect(isAgentHost('127.0.0.1', 8701)).toBe(false);
    expect(isAgentHost('192.168.1.10:8701', 8701)).toBe(false);
    expect(isAgentHost(undefined, 8701)).toBe(false);
  });

  it('validates application/json content types and origin allowlists', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/plain')).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);

    const allowed = new Set(['http://127.0.0.1:8701', 'http://localhost:8701']);
    expect(isAllowedOrigin('http://127.0.0.1:8701', allowed)).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:8701/reports', allowed)).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:9999', allowed)).toBe(false);
    expect(isAllowedOrigin('https://attacker.example', allowed)).toBe(false);
    expect(isAllowedOrigin('not a url', allowed)).toBe(false);
    expect(isAllowedOrigin(undefined, allowed)).toBe(false);
  });

  it('preserves re-exports on server/src/agent/http.ts and server/src/http/wsGateway.ts', () => {
    expect(agentIsAgentHost).toBe(isAgentHost);
    expect(agentIsJsonContentType).toBe(isJsonContentType);
    expect(gatewayIsAllowedHost).toBe(isAllowedHost);
    expect(gatewayIsAllowedOrigin).toBe(isAllowedOrigin);
  });
});
