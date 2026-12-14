import os from 'node:os';
import path from 'node:path';

export function resolveDataDir(explicit, env = process.env, platform = process.platform, home = os.homedir()) {
  const override = explicit || env.STUDY_DATA_DIR;
  if (override) return path.resolve(override);
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Study Studio');
  }
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Study Studio');
  const base = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  return path.join(base, 'study-studio');
}