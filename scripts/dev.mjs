#!/usr/bin/env node
import { spawn } from 'node:child_process';

const mode = process.argv[2] === 'start' ? 'start' : 'dev';
const children = [];

function launch(name, command, args, env = process.env) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  children.push(child);
  child.on('exit', (code, signal) => {
    if (signal) return;
    if (code && code !== 0) {
      process.stderr.write(`[tina:${name}] exited with code ${code}\n`);
      shutdown(code);
    }
  });
  return child;
}

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already exited child.
    }
  }
  process.exit(exitCode);
}

process.once('SIGINT', () => shutdown(0));
process.once('SIGTERM', () => shutdown(0));

if (mode === 'start') {
  launch('daemon', 'node', ['apps/daemon/dist/index.js']);
  launch('desktop', 'pnpm', ['--filter', '@tina/desktop', 'exec', 'electron', '.']);
} else {
  launch('daemon', 'pnpm', ['--filter', '@tina/daemon', 'dev']);
  launch('desktop', 'pnpm', ['--filter', '@tina/desktop', 'dev']);
}
