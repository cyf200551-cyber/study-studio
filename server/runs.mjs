/**
 * Study Studio — cancellable, idempotent model-run registry.
 *
 * A "run" is one explicit server-side model operation (a learning answer, a
 * text interview turn, or a two-reviewer-plus-summary council). Runs are kept
 * in memory only: they carry AbortControllers and must never be persisted.
 *
 * Guarantees:
 * - Every run has a public `runId`.
 * - `cancel(runId)` aborts the in-flight fetch and marks the run cancelled.
 * - A wall-clock timer marks an overrun run `timed_out` and aborts it.
 * - Starting again with the same `idempotencyKey` and the same fingerprint
 *   returns the existing run instead of spending a second model call. The same
 *   key with a different fingerprint is rejected.
 * - Public snapshots never contain controllers, promises or credentials.
 */

import crypto from 'node:crypto';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out']);
const DEFAULT_MAX_RETAINED = 200;

export class RunError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RunError';
    this.code = code;
  }
}

function makeRunId() {
  return `run-${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

function publicError(error) {
  if (error instanceof RunError) {
    return { code: error.code, message: String(error.message || '').slice(0, 500) };
  }
  const code =
    typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
      ? error.code
      : 'RUN_FAILED';
  const message = String(error?.message || '模型运行失败').slice(0, 500);
  return { code, message };
}

export class RunManager {
  constructor({ maxRetained = DEFAULT_MAX_RETAINED, now = () => Date.now() } = {}) {
    this.maxRetained = Number.isInteger(maxRetained) && maxRetained > 0 ? maxRetained : DEFAULT_MAX_RETAINED;
    this.now = now;
    this.runs = new Map();
    this.byKey = new Map();
  }

  _isTerminal(run) {
    return TERMINAL.has(run.status);
  }

  _prune() {
    if (this.runs.size <= this.maxRetained) return;
    for (const [id, run] of this.runs) {
      if (this.runs.size <= this.maxRetained) break;
      if (!this._isTerminal(run)) continue;
      this.runs.delete(id);
      if (run.idempotencyKey && this.byKey.get(run.idempotencyKey) === id) {
        this.byKey.delete(run.idempotencyKey);
      }
    }
  }

  _finish(run, status, { result = null, error = null } = {}) {
    if (!this._isTerminal(run)) {
      run.status = status;
      run.result = result;
      run.error = error;
    }
    run.finishedAt = this.now();
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }
    this._prune();
  }

  /**
   * Start (or dedupe) one run. Returns `{ run, deduplicated }`, where `run` is
   * a public snapshot. `execute` receives `{ signal, run }` and may update
   * `run.turnId` before polling observes it.
   */
  start({ kind, idempotencyKey = null, fingerprint = null, timeoutMs = 45_000, execute }) {
    if (typeof execute !== 'function') {
      throw new RunError('RUN_INVALID', 'run 缺少 execute 函数。');
    }
    const key = idempotencyKey == null ? null : String(idempotencyKey).trim().slice(0, 200);
    if (key) {
      const existingId = this.byKey.get(key);
      const existing = existingId ? this.runs.get(existingId) : null;
      if (existing) {
        if (
          existing.fingerprint &&
          fingerprint &&
          existing.fingerprint !== fingerprint
        ) {
          throw new RunError(
            'RUN_IDEMPOTENCY_CONFLICT',
            `幂等键「${key}」已用于不同的模型运行，拒绝覆盖。请换一个新键重试。`
          );
        }
        return { run: this.public(existing), deduplicated: true, internal: existing };
      }
    }

    const timeout = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45_000;
    const now = this.now();
    const run = {
      id: makeRunId(),
      kind: String(kind || 'model').slice(0, 40),
      idempotencyKey: key,
      fingerprint,
      status: 'running',
      timeoutMs: timeout,
      turnId: null,
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      result: null,
      error: null,
      controller: new AbortController(),
      timer: null,
      promise: null,
    };

    this.runs.set(run.id, run);
    if (key) this.byKey.set(key, run.id);

    run.timer = setTimeout(() => {
      if (this._isTerminal(run)) return;
      const error = new Error('模型运行超时，已终止。');
      error.code = 'RUN_TIMEOUT';
      // Mark first so the provider's ABORTED error cannot overwrite the cause.
      run.status = 'timed_out';
      run.error = publicError(error);
      run.finishedAt = this.now();
      try {
        run.controller.abort(error);
      } catch {
        // Ignore abort failures; the terminal snapshot is still authoritative.
      }
      this._prune();
    }, timeout);
    run.timer.unref?.();

    run.promise = Promise.resolve()
      .then(() => execute({ signal: run.controller.signal, run }))
      .then(
        (result) => {
          if (!this._isTerminal(run)) this._finish(run, 'completed', { result: result ?? null });
          return run;
        },
        (error) => {
          if (!this._isTerminal(run)) {
            this._finish(run, 'failed', { error: publicError(error) });
          }
          return run;
        }
      )
      .finally(() => {
        if (run.timer) {
          clearTimeout(run.timer);
          run.timer = null;
        }
      });

    // The stored promise always resolves; this only documents the contract.
    run.promise.catch(() => {});

    return { run: this.public(run), deduplicated: false, internal: run };
  }

  get(runId) {
    const id = String(runId || '').trim();
    if (!id) throw new RunError('RUN_ID_REQUIRED', '需要 runId。');
    const run = this.runs.get(id);
    if (!run) throw new RunError('RUN_NOT_FOUND', `未找到模型运行：${id}`);
    return this.public(run);
  }

  cancel(runId) {
    const id = String(runId || '').trim();
    if (!id) throw new RunError('RUN_ID_REQUIRED', '需要 runId。');
    const run = this.runs.get(id);
    if (!run) throw new RunError('RUN_NOT_FOUND', `未找到模型运行：${id}`);
    if (this._isTerminal(run)) {
      return { run: this.public(run), canceled: false, alreadyFinished: true };
    }
    const error = new Error('模型运行已被用户取消。');
    error.code = 'RUN_CANCELLED';
    run.status = 'cancelled';
    run.error = publicError(error);
    run.finishedAt = this.now();
    try {
      run.controller.abort(error);
    } catch {
      // Ignore abort failures; the terminal snapshot is still authoritative.
    }
    return { run: this.public(run), canceled: true, alreadyFinished: false };
  }

  async wait(runId) {
    const id = String(runId || '').trim();
    const run = this.runs.get(id);
    if (!run) throw new RunError('RUN_NOT_FOUND', `未找到模型运行：${id}`);
    await run.promise;
    return this.public(run);
  }

  public(run) {
    if (!run) return null;
    return {
      id: run.id,
      kind: run.kind,
      status: run.status,
      idempotencyKey: run.idempotencyKey,
      turnId: run.turnId || null,
      timeoutMs: run.timeoutMs,
      createdAt: new Date(run.createdAt).toISOString(),
      startedAt: new Date(run.startedAt).toISOString(),
      finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : null,
      result: run.result ?? null,
      error: run.error || null,
      cancelable: !this._isTerminal(run),
    };
  }

  /** Test/diagnostic helper: only public snapshots, newest first. */
  list() {
    return [...this.runs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((run) => this.public(run));
  }
}

/** Process-wide registry shared by every UI/MCP entry point. */
export const runtimeRuns = new RunManager();
