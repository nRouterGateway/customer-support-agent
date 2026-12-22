import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HEADER_NAMES } from '@nrouter_ai/sdk';

const projectRoot = path.resolve(__dirname, '..');

describe('repository guards', () => {
  it('checks package.json dependencies', () => {
    const pkgStr = fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8');
    const pkg = JSON.parse(pkgStr);
    
    // Only one dependency allowed, must be exact version
    const deps = pkg.dependencies || {};
    const depNames = Object.keys(deps);
    
    expect(depNames).toEqual(['@nrouter_ai/sdk']);
    const version = deps['@nrouter_ai/sdk'];
    expect(version).not.toMatch(/^[\^\~]/); // Must not start with ^ or ~
  });

  function getFiles(dir: string): string[] {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const res = path.resolve(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...getFiles(res));
      } else {
        files.push(res);
      }
    }
    return files;
  }

  it('checks no node: or fs/path imports in edge-safe src (except node.ts/cli.ts/postgres.ts)', () => {
    const srcDir = path.join(projectRoot, 'src');
    if (!fs.existsSync(srcDir)) return;
    
    const files = getFiles(srcDir);
    for (const file of files) {
      if (file.endsWith('node.ts') || file.endsWith('cli.ts') || file.endsWith('postgres.ts')) continue;
      
      const content = fs.readFileSync(file, 'utf-8');
      
      // Look for imports
      const hasNodeImport = /from\s+['"]node:/g.test(content) || /import\s+['"]node:/g.test(content);
      const hasFsPathImport = /from\s+['"](?:fs|path)['"]/g.test(content) || /import\s+['"](?:fs|path)['"]/g.test(content);
      
      expect(hasNodeImport).toBe(false);
      expect(hasFsPathImport).toBe(false);
    }
  });

  it('checks no fetch() in src (except knowledge/fetch.ts)', () => {
    const srcDir = path.join(projectRoot, 'src');
    if (!fs.existsSync(srcDir)) return;
    
    const files = getFiles(srcDir);
    for (const file of files) {
      // Normalize path for Windows/Unix
      const normalizedPath = file.replace(/\\/g, '/');
      if (normalizedPath.endsWith('src/knowledge/fetch.ts')) continue;
      
      const content = fs.readFileSync(file, 'utf-8');
      expect(content).not.toMatch(/fetch\(/);
    }
  });

  const forbiddenPatterns = [
    new RegExp(['g', 'u', 'r', 'u'].join(''), 'i'),
    new RegExp(['s', 'u', 'p', 'a', 'b', 'a', 's', 'e'].join(''), 'i'),
    new RegExp(['a', 'z', 'u', 'r', 'e', 'c', 'o', 'n', 't', 'a', 'i', 'n', 'e', 'r', 'a', 'p', 'p', 's'].join(''), 'i'),
    new RegExp(['\\.', 'v', 'a', 'u', 'l', 't', '\\.', 'a', 'z', 'u', 'r', 'e', '\\.', 'n', 'e', 't'].join(''), 'i'),
    new RegExp(['n', 'r', 'o', 'u', 't', 'e', 'r', '-', 'k', 'v'].join(''), 'i'),
    new RegExp(['p', 'j', 'k', 'a', 'x', 'r', 'v', 'v', 'i', 'x', 'p', 'w', 'q', 'm', 't', 'k', 't', 'k', 'g', 'c'].join(''), 'i'),
    new RegExp(['c', 's', 'p', 'i', 'v', 'w', 'n', 'g', 'u', 'a', 'w', 'r', 'f', 'a', 'h', 'y', 'z', 'k', 'n', 'f'].join(''), 'i'),
    new RegExp(['h', 'x', 's', 'c', 'm', 'd', 't', 's', 'l', 'r', 'j', 'x', 'b', 'n', 'e', 'w', 'g', 'j', 'f', 'm'].join(''), 'i'),
    new RegExp(['w', 'o', 'h', 'c', 'z', 'u', 'v', 't', 'j', 'u', 'w', 'a', 'm', 'b', 'h', 'l', 'u', 'f', 'x', 'g'].join(''), 'i'),
    new RegExp(['S', 'E', 'R', 'V', 'I', 'C', 'E', '_', 'R', 'O', 'L', 'E'].join('')),
    new RegExp(['s', 'k', '-', 'n', 'r', 'o', 'u', 't', 'e', 'r', '-', '[A-Za-z0-9_-]{20,}'].join('')),
    new RegExp(['\\b', 'c', 'o', 'r', 't', 'e', 'x', '\\b'].join(''), 'i'),
    new RegExp(['l', 'l', 'm', 'l', 'i', 'n', 'g', 'u', 'a'].join(''), 'i'),
    new RegExp(['l', 'i', 't', 'e', 'l', 'l', 'm'].join(''), 'i'),
    new RegExp(['a', 'p', 'i', '\\.', 'd', 'e', 'v', '\\.', 'n', 'r', 'o', 'u', 't', 'e', 'r', '\\.', 'a', 'i'].join(''), 'i'),
    new RegExp([':', '4', '0', '0', '0', '\\b'].join('')),
    new RegExp([':', '7', '4', '4', '3', '\\b'].join('')),
    new RegExp(['b', 'y', 'o', 'k', '_', 'f', 'i', 'r', 's', 't'].join(''), 'i'),
  ];

  it('checks public-leak scan over specified directories', () => {
    const dirsToScan = ['src', 'test', 'e2e', 'examples', 'evals', 'bin', 'migrations'].map(d => path.join(projectRoot, d));
    const filesToScan: string[] = [];
    
    for (const dir of dirsToScan) {
      if (fs.existsSync(dir)) {
        filesToScan.push(...getFiles(dir));
      }
    }
    
    const rootFiles = ['CLAUDE.md', 'README.md', 'package.json'].map(f => path.join(projectRoot, f));
    for (const file of rootFiles) {
      if (fs.existsSync(file)) {
        filesToScan.push(file);
      }
    }
    
    for (const file of filesToScan) {
      if (file.endsWith('guards.test.ts')) continue; // Skip self
      
      const content = fs.readFileSync(file, 'utf-8');
      
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) {
          throw new Error(`Leak detected in ${file} for pattern ${pattern}`);
        }
      }
    }
  });

  it('self-tests the forbidden patterns', () => {
    const samples = [
      ['g', 'u', 'r', 'u'].join(''),
      ['s', 'u', 'p', 'a', 'b', 'a', 's', 'e'].join(''),
      ['a', 'z', 'u', 'r', 'e', 'c', 'o', 'n', 't', 'a', 'i', 'n', 'e', 'r', 'a', 'p', 'p', 's'].join(''),
      ['.', 'v', 'a', 'u', 'l', 't', '.', 'a', 'z', 'u', 'r', 'e', '.', 'n', 'e', 't'].join(''),
      ['n', 'r', 'o', 'u', 't', 'e', 'r', '-', 'k', 'v'].join(''),
      ['p', 'j', 'k', 'a', 'x', 'r', 'v', 'v', 'i', 'x', 'p', 'w', 'q', 'm', 't', 'k', 't', 'k', 'g', 'c'].join(''),
      ['c', 's', 'p', 'i', 'v', 'w', 'n', 'g', 'u', 'a', 'w', 'r', 'f', 'a', 'h', 'y', 'z', 'k', 'n', 'f'].join(''),
      ['h', 'x', 's', 'c', 'm', 'd', 't', 's', 'l', 'r', 'j', 'x', 'b', 'n', 'e', 'w', 'g', 'j', 'f', 'm'].join(''),
      ['w', 'o', 'h', 'c', 'z', 'u', 'v', 't', 'j', 'u', 'w', 'a', 'm', 'b', 'h', 'l', 'u', 'f', 'x', 'g'].join(''),
      ['S', 'E', 'R', 'V', 'I', 'C', 'E', '_', 'R', 'O', 'L', 'E'].join(''),
      ['s', 'k', '-', 'n', 'r', 'o', 'u', 't', 'e', 'r', '-', '12345678901234567890'].join(''),
      ['C', 'o', 'r', 't', 'e', 'x'].join(''),
      ['L', 'L', 'M', 'L', 'i', 'n', 'g', 'u', 'a'].join(''),
      ['L', 'i', 't', 'e', 'L', 'L', 'M'].join(''),
      ['a', 'p', 'i', '.', 'd', 'e', 'v', '.', 'n', 'r', 'o', 'u', 't', 'e', 'r', '.', 'a', 'i'].join(''),
      ['http://localhost', ':4000'].join(''),
      ['https://sidecar', ':7443'].join(''),
      ['b', 'y', 'o', 'k', '_', 'f', 'i', 'r', 's', 't'].join(''),
    ];

    expect(samples).toHaveLength(forbiddenPatterns.length);
    for (let i = 0; i < forbiddenPatterns.length; i++) {
      expect(forbiddenPatterns[i]!.test(samples[i]!), `pattern[${i}]`).toBe(true);
    }
  });

  // AUTO-3: Spec-honesty guard for quickstart KB docs & curated answers
  it('verifies examples/quickstart/docs/*.md only name real x-nr-* headers from @nrouter_ai/sdk / spec and drop stale auto/alias claims', () => {
    const specHeaders = new Set<string>([
      ...HEADER_NAMES,
      // Additional wire headers defined in the nRouter SDK spec
      'x-nr-routing',
      'x-nr-attempts',
      'x-nr-intent',
      'x-nr-compression',
      'x-nr-funding-source',
      'x-nr-byok-fallback',
      'x-nr-pot-fallback',
      'x-nr-allowance-reset',
      'x-nr-model-deprecated',
      'x-nr-deprecation-notice',
      'x-nr-tags',
      'x-nr-compress',
      'x-nr-host',
      'x-nr-mcp-server',
      'x-nr-trace',
      'x-nr-trace-stages',
      'x-nr-session-id',
      'x-nr-client-language',
    ]);

    const fakeHeaders = ['x-nr-served-model', 'x-nr-auto-tier', 'x-nr-selection-source'];
    const docsDir = path.join(projectRoot, 'examples', 'quickstart', 'docs');
    const mdFiles = getFiles(docsDir).filter((f) => f.endsWith('.md'));
    expect(mdFiles.length).toBeGreaterThan(0);

    for (const file of mdFiles) {
      const content = fs.readFileSync(file, 'utf-8');
      const foundHeaders = content.match(/\bx-nr-[a-z0-9-]+/gi) ?? [];
      for (const h of foundHeaders) {
        const lower = h.toLowerCase();
        expect(fakeHeaders, `${file} must not name withdrawn/fake header ${lower}`).not.toContain(lower);
        expect(specHeaders.has(lower), `${file} names unknown x-nr-* header ${lower}`).toBe(true);
      }
      expect(content.toLowerCase(), `${file} has stale sub-400ms claim`).not.toContain('sub-400ms');
      expect(content.toLowerCase(), `${file} calls nrouter/auto a smart router alias`).not.toContain('smart router alias');
    }

    const e2eJev = fs.readFileSync(path.join(projectRoot, 'e2e', 'fixtures', 'docs', 'jev-classification.md'), 'utf-8');
    expect(e2eJev.toLowerCase()).not.toContain('sub-400ms');
    expect(e2eJev.toLowerCase()).not.toContain('smart router alias');
  });
});
