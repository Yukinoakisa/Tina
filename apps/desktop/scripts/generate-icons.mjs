#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(SCRIPT_DIR, '..', 'assets');
const SOURCE_SVG = path.join(ASSETS_DIR, 'icon.svg');

const PNG_SIZES = [16, 32, 64, 128, 256, 512, 1024];
const ICONSET_ENTRIES = [
  { name: 'icon_16x16.png', size: 16 },
  { name: 'icon_16x16@2x.png', size: 32 },
  { name: 'icon_32x32.png', size: 32 },
  { name: 'icon_32x32@2x.png', size: 64 },
  { name: 'icon_128x128.png', size: 128 },
  { name: 'icon_128x128@2x.png', size: 256 },
  { name: 'icon_256x256.png', size: 256 },
  { name: 'icon_256x256@2x.png', size: 512 },
  { name: 'icon_512x512.png', size: 512 },
  { name: 'icon_512x512@2x.png', size: 1024 },
];

function runChecked(command, args, label) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`${label} failed to launch (${command}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = (result.stderr || result.stdout || '').trim();
    throw new Error(`${label} exited with code ${result.status}${details ? `: ${details}` : ''}`);
  }
}

function hasCommand(command) {
  const probe = spawnSync('which', [command], { encoding: 'utf8' });
  return probe.status === 0;
}

function rasterizeMasterPng(svgPath, tempDir) {
  const masterPng = path.join(tempDir, 'master-1024.png');

  if (hasCommand('rsvg-convert')) {
    runChecked('rsvg-convert', ['-w', '1024', '-h', '1024', svgPath, '-o', masterPng], 'rsvg-convert');
    return masterPng;
  }

  if (process.platform === 'darwin' && hasCommand('qlmanage')) {
    runChecked('qlmanage', ['-t', '-s', '1024', '-o', tempDir, svgPath], 'qlmanage');
    const rendered = path.join(tempDir, `${path.basename(svgPath)}.png`);
    if (!fs.existsSync(rendered)) {
      throw new Error(`Expected qlmanage output at ${rendered}`);
    }
    fs.copyFileSync(rendered, masterPng);
    return masterPng;
  }

  throw new Error(
    'No supported SVG rasterizer found (requires rsvg-convert or macOS qlmanage).',
  );
}

function resizePng(sourcePng, size, targetPng) {
  if (process.platform === 'darwin' && hasCommand('sips')) {
    runChecked('sips', ['-z', String(size), String(size), sourcePng, '--out', targetPng], `sips ${size}x${size}`);
    return;
  }
  if (hasCommand('rsvg-convert')) {
    runChecked(
      'rsvg-convert',
      ['-w', String(size), '-h', String(size), SOURCE_SVG, '-o', targetPng],
      `rsvg-convert ${size}x${size}`,
    );
    return;
  }
  throw new Error('No supported PNG resizer found (requires macOS sips or rsvg-convert).');
}

function main() {
  if (!fs.existsSync(SOURCE_SVG)) {
    throw new Error(`Source SVG not found at ${SOURCE_SVG}`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tina-icons-'));
  try {
    const masterPng = rasterizeMasterPng(SOURCE_SVG, tempDir);

    for (const size of PNG_SIZES) {
      const outPath = path.join(ASSETS_DIR, `icon-${size}.png`);
      if (size === 1024) {
        fs.copyFileSync(masterPng, outPath);
      } else {
        resizePng(masterPng, size, outPath);
      }
    }

    // Default canonical icon.png (512x512) used by BrowserWindow & Dock branding
    fs.copyFileSync(path.join(ASSETS_DIR, 'icon-512.png'), path.join(ASSETS_DIR, 'icon.png'));

    if (process.platform === 'darwin' && hasCommand('iconutil')) {
      const iconsetDir = path.join(tempDir, 'Tina.iconset');
      fs.mkdirSync(iconsetDir, { recursive: true });
      for (const entry of ICONSET_ENTRIES) {
        fs.copyFileSync(
          path.join(ASSETS_DIR, `icon-${entry.size}.png`),
          path.join(iconsetDir, entry.name),
        );
      }
      const icnsPath = path.join(ASSETS_DIR, 'icon.icns');
      runChecked('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], 'iconutil');
      process.stdout.write(`Generated PNGs and macOS icon.icns in ${ASSETS_DIR}\n`);
    } else {
      process.stdout.write(
        `Generated PNGs in ${ASSETS_DIR} (skipped icon.icns: macOS iconutil not available)\n`,
      );
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
