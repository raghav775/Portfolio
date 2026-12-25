import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { renderToolDocs } from '../../src/cli/mcp-docs.js';

it('docs/MCP_TOOLS.md matches the registered tools (run `npm run docs:mcp` to update)', () => {
  const file = readFileSync(new URL('../../docs/MCP_TOOLS.md', import.meta.url), 'utf8');
  expect(file).toBe(renderToolDocs());
});
