import { mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const label = 'com.brycecole.newswire.outlook';
const home = homedir();
const worker = resolve(dirname(fileURLToPath(import.meta.url)), 'worker.mjs');
const logs = join(home, 'Library', 'Logs', 'newswire');
const plistPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`);

const plist = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  `  <key>Label</key><string>${label}</string>`,
  '  <key>ProgramArguments</key>',
  '  <array>',
  `    <string>${process.execPath}</string>`,
  `    <string>${worker}</string>`,
  '  </array>',
  '  <key>RunAtLoad</key><true/>',
  '  <key>KeepAlive</key><true/>',
  '  <key>ThrottleInterval</key><integer>10</integer>',
  '  <key>ProcessType</key><string>Background</string>',
  `  <key>StandardOutPath</key><string>${join(logs, 'outlook.log')}</string>`,
  `  <key>StandardErrorPath</key><string>${join(logs, 'outlook.error.log')}</string>`,
  `  <key>WorkingDirectory</key><string>${resolve(dirname(worker), '..', '..')}</string>`,
  '</dict>',
  '</plist>',
  '',
].join('\n');

await mkdir(logs, { recursive: true });
await mkdir(dirname(plistPath), { recursive: true });
await writeFile(plistPath, plist, { mode: 0o644 });

const target = `gui/${process.getuid()}/${label}`;
spawnSync('launchctl', ['bootout', target], { stdio: 'ignore' });
const boot = spawnSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistPath], { encoding: 'utf8' });
if (boot.status !== 0) {
  console.error(boot.stderr?.trim() || 'launchctl bootstrap failed');
  process.exitCode = 1;
} else {
  console.log(`Loaded ${label}. Logs: ${join(logs, 'outlook.log')}`);
}
