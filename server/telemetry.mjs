/**
 * Compatibility entry point.
 *
 * The implementation moved to the optional local package
 * `extensions/study-telemetry`. Core Study Studio no longer imports this file;
 * it is kept only so existing scripts and tests can keep importing the old
 * path without downloading anything.
 */

export * from '../extensions/study-telemetry/index.mjs';
