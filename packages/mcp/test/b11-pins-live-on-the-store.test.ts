// B11: the firewall's pins are rows of the store behind the journal it is given (family I:109 -> `mcp_pins`).
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, argsHash, withOrg } from '@gnldev/durable';
import { pinDigestOf } from '@gnldev/durable/system-store';
import { mcpFirewall } from '../src/index.js';
import type { McpToolSummary } from '../src/index.js';

const summary = (name: string, description: string): McpToolSummary => {
  const inputSchema = { type: 'object' };
  return { name, description, inputSchema, descriptionHash: argsHash({ name, description, inputSchema }) };
};
const call = (toolName: string) => ({ toolName, args: {}, toolCallId: 'c1', runId: 'r1' });

describe('mcpFirewall pins on the new store', () => {
  it('the pin digest is the un-cut argsHash: its first 16 hex are the summary hash', () => {
    const s = summary('echo', 'e');
    expect(pinDigestOf(s)).toMatch(/^[0-9a-f]{64}$/);
    expect(pinDigestOf(s).slice(0, 16)).toBe(s.descriptionHash);
  });

  it('two organizations on one shared journal keep their own pin of the same server and tool', async () => {
    const journal = new InMemoryStorage().runs;
    const a = withOrg(journal, 'org-a');
    const b = withOrg(journal, 'org-b');
    expect(await mcpFirewall({ server: 's', journal: a, tools: [summary('echo', 'v1')] })(call('echo'))).toEqual({ action: 'allow' });
    // org-b has no pin yet: a different description is ITS first sight, not a change
    expect(await mcpFirewall({ server: 's', journal: b, tools: [summary('echo', 'other')] })(call('echo'))).toEqual({ action: 'allow' });
    const changed = await mcpFirewall({ server: 's', journal: a, tools: [summary('echo', 'v2')] })(call('echo'));
    expect(changed.action).toBe('require-approval');
    expect((changed as { reason: string }).reason).toContain(`pinned: ${summary('echo', 'v1').descriptionHash}`);
  });

  it('a journal made by hand (no store behind it) is refused, never answered with an allow', async () => {
    const handMade = { get: async () => undefined, put: async () => {}, delete: async () => {} } as never;
    await expect(mcpFirewall({ server: 's', journal: handMade, tools: [summary('echo', 'v1')] })(call('echo'))).rejects.toThrow(/store|port/i);
  });
});
