import { spawnSync } from 'node:child_process';

/**
 * Some restricted worktrees (including the DSH Windows sandbox) deny child
 * process creation. Tests that require a real subprocess are skipped there;
 * normal CI and developer machines run them unchanged.
 */
export const subprocessAvailable = (() => {
  try {
    const result = spawnSync(process.execPath, ['-e', ''], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      windowsHide: true,
    });
    return !result.error || result.error.code !== 'EPERM';
  } catch {
    return false;
  }
})();

export const subprocessSkip = subprocessAvailable
  ? false
  : 'DSH sandbox denies child-process spawn (EPERM); run outside the sandbox';
