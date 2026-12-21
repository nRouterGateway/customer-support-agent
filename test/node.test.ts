import { describe, it, expect } from 'vitest';
import { readDocsDir, loadDocsFromDirectory, unwrapMdxContainers, saveKnowledgeIndex } from '../src/node.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('readDocsDir', () => {
  it('maps an index page to its folder address, the way a docs site serves it', async () => {
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nrouter-test-'));
    try {
      await fs.mkdir(path.join(tmpdir, 'guides'));
      await fs.writeFile(path.join(tmpdir, 'index.mdx'), 'Root.');
      await fs.writeFile(path.join(tmpdir, 'guides', 'index.mdx'), 'Guides home.');
      await fs.writeFile(path.join(tmpdir, 'guides', 'indexing.mdx'), 'A page whose name only starts with index.');

      const urls = (await readDocsDir(tmpdir, 'https://example.com/docs')).map(d => d.url).sort();
      expect(urls).toEqual(['https://example.com/docs', 'https://example.com/docs/guides', 'https://example.com/docs/guides/indexing']);
    } finally {
      await fs.rm(tmpdir, { recursive: true, force: true });
    }
  });

  it('parses frontmatter and builds correct urls', async () => {
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nrouter-test-'));
    try {
      await fs.writeFile(path.join(tmpdir, 'doc1.md'), `---\ntitle: Doc 1\naudiences: [internal, support]\n---\nBody text.`);
      await fs.writeFile(path.join(tmpdir, 'doc2.txt'), `No frontmatter here.`);
      
      const docs = await readDocsDir(tmpdir, 'https://docs.nrouter.ai');
      expect(docs).toHaveLength(2);
      
      const d1 = docs.find(d => d.url === 'https://docs.nrouter.ai/doc1');
      expect(d1).toBeDefined();
      expect(d1?.title).toBe('Doc 1');
      expect(d1?.audiences).toEqual(['internal', 'support']);
      expect(d1?.content).toBe('Body text.');

      const d2 = docs.find(d => d.url === 'https://docs.nrouter.ai/doc2');
      expect(d2).toBeDefined();
      expect(d2?.title).toBe('doc2.txt');
      expect(d2?.audiences).toBeUndefined();
      expect(d2?.content).toBe('No frontmatter here.');
    } finally {
      await fs.rm(tmpdir, { recursive: true, force: true });
    }
  });

  it('unwraps Accordions/Accordion/Tabs/Tab MDX tags and runs optional preprocess hook', async () => {
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nrouter-mdx-test-'));
    try {
      await fs.mkdir(path.join(tmpdir, 'guides'));
      await fs.writeFile(
        path.join(tmpdir, 'guides', 'byok.mdx'),
        `---
title: BYOK
---
Cost is <ByokAddonPrice /> with <ByokTokenLimit /> limit.

<Tabs items={['TypeScript', 'Python']}>
  <Tab value="TypeScript">
\`\`\`ts
const tag = '<Accordion title="literal">';
\`\`\`
  </Tab>
  <Tab value="Python">
Use the Python SDK.
  </Tab>
</Tabs>

<Accordions type="single">
  <Accordion title="Is BYOK free?">
  Default is <ByokAddonPrice />.
  </Accordion>
</Accordions>
`,
      );

      const seenPaths: string[] = [];
      const docs = await loadDocsFromDirectory(tmpdir, 'https://nrouter.ai/docs', {
        preprocess(raw, relPath) {
          seenPaths.push(relPath);
          return raw
            .replace(/<ByokAddonPrice\s*\/>/g, '$20/mo')
            .replace(/<ByokTokenLimit\s*\/>/g, '500M tokens/mo');
        },
      });

      expect(seenPaths).toEqual(['guides/byok.mdx']);
      expect(docs).toHaveLength(1);
      const content = docs[0]!.content;
      expect(content).toContain('Cost is $20/mo with 500M tokens/mo limit.');
      expect(content).toContain('#### TypeScript');
      expect(content).toContain('#### Python');
      expect(content).toContain('### Is BYOK free?');
      expect(content).toContain('Default is $20/mo.');
      // Fenced code blocks are preserved untouched
      expect(content).toContain(`const tag = '<Accordion title="literal">';`);
      // MDX wrapper tags outside code blocks are removed
      expect(content).not.toContain('<Accordions');
      expect(content).not.toContain('</Accordions>');
      expect(content).not.toContain('<Tabs');
      expect(content).not.toContain('</Tabs>');
      expect(content).not.toContain('<Tab ');
      expect(content).not.toContain('</Tab>');
      expect(content).not.toContain('</Accordion>');
    } finally {
      await fs.rm(tmpdir, { recursive: true, force: true });
    }
  });

  it('unwrapMdxContainers handles plain markdown without altering it', () => {
    expect(unwrapMdxContainers('Hello **world**.')).toBe('Hello **world**.');
  });
});

describe('saveKnowledgeIndex', () => {
  it('saves atomically', async () => {
    const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), 'nrouter-test-'));
    try {
      const outPath = path.join(tmpdir, 'idx.json');
      const fakeIndex: any = { version: 1, embeddingModel: 'test', dimensions: 10, createdAt: '2026-09-12T00:00:00Z', chunks: [] };
      await saveKnowledgeIndex(outPath, fakeIndex);
      
      const saved = JSON.parse(await fs.readFile(outPath, 'utf-8'));
      expect(saved.version).toBe(1);
    } finally {
      await fs.rm(tmpdir, { recursive: true, force: true });
    }
  });
});
