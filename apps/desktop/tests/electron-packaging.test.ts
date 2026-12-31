// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import viteConfig from '../vite.config.js';
import { resolveDefaultDaemonEntryPath } from '../electron/daemon-manager.js';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TESTS_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');

describe('Electron packaging & file:// boot regression checks', () => {
  it('configures Vite with relative base "./" for Electron file:// loading', () => {
    const resolved = typeof viteConfig === 'function' ? viteConfig({ command: 'build', mode: 'production' }) : viteConfig;
    expect(resolved.base).toBe('./');
  });

  it('emits dist/index.html with only relative asset paths (no root-absolute /assets/)', () => {
    const distHtmlPath = path.join(DESKTOP_ROOT, 'dist', 'index.html');
    expect(fs.existsSync(distHtmlPath)).toBe(true);

    const html = fs.readFileSync(distHtmlPath, 'utf8');
    expect(html).not.toMatch(/(?:src|href)=["']\/assets\//);
    expect(html).toMatch(/src=["']\.\/assets\/[^"']+\.js["']/);
    expect(html).toMatch(/href=["']\.\/assets\/[^"']+\.css["']/);
  });

  it('compiles Electron preload as CommonJS (.cjs) compatible with sandbox: true', () => {
    const preloadCjsPath = path.join(DESKTOP_ROOT, 'dist-electron', 'preload.cjs');
    const stalePreloadJsPath = path.join(DESKTOP_ROOT, 'dist-electron', 'preload.js');
    const mainJsPath = path.join(DESKTOP_ROOT, 'dist-electron', 'main.js');

    expect(fs.existsSync(preloadCjsPath)).toBe(true);
    expect(fs.existsSync(stalePreloadJsPath)).toBe(false);
    expect(fs.existsSync(mainJsPath)).toBe(true);

    const preloadCode = fs.readFileSync(preloadCjsPath, 'utf8');
    // Sandboxed preload must use CommonJS require('electron') with zero bare ESM import/export.
    expect(preloadCode).toMatch(/require\(["']electron["']\)/);
    expect(preloadCode).not.toMatch(/^\s*import\s+/m);
    expect(preloadCode).not.toMatch(/^\s*export\s+/m);

    const mainCode = fs.readFileSync(mainJsPath, 'utf8');
    expect(mainCode).toContain('preload.cjs');
  });

  it('resolves apps/daemon/dist/index.js accurately from compiled dist-electron directory', () => {
    const distElectronDir = path.join(DESKTOP_ROOT, 'dist-electron');
    const resolvedEntry = resolveDefaultDaemonEntryPath(distElectronDir);
    const expectedEntry = path.join(REPO_ROOT, 'apps', 'daemon', 'dist', 'index.js');

    expect(resolvedEntry).toBe(expectedEntry);
    expect(fs.existsSync(resolvedEntry)).toBe(true);
  });
});
