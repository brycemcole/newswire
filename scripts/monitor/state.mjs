import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { withFileLock } from './evidence-store.mjs';

const file = process.env.NEWSWIRE_MONITOR_STATE ?? join(homedir(), '.config', 'newswire', 'monitor-state.json');

export async function load() {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export async function save(state) {
  const kept = Object.fromEntries(Object.entries(state).filter(([, entry]) => Date.now() - Date.parse(entry.at) < 21 * 86400000));
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
  try { await rename(temporary, file); }
  catch (error) { await unlink(temporary).catch(() => {}); throw error; }
}

export async function mergeSave(updates) {
  if (!Object.keys(updates).length) return;
  return withFileLock(file, async () => {
    const current = await load();
    for (const [key, value] of Object.entries(updates)) {
      if (key === 'alert:last' && current[key] && Date.parse(current[key].at) > Date.parse(value.at)) continue;
      current[key] = value;
    }
    await save(current);
  });
}

export function statePath() {
  return file;
}
