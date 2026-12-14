/**
 * Minimal streaming WAV writer used by the macOS/Linux audio backend.
 *
 * The capture process writes raw PCM to stdout; this module keeps a valid
 * 44-byte RIFF/WAVE header on disk while appending the streamed PCM.  The
 * header is patched when the recording is finalised, so a crash still leaves
 * a playable file with the data already written.
 */

import fs from 'node:fs';

export const WAV_HEADER_BYTES = 44;

function buildHeader(dataBytes, { sampleRate, channels, bitsPerSample }) {
  const safeBytes = Math.max(0, Math.min(Number(dataBytes) || 0, 0xffffffff - 36));
  const blockAlign = Math.max(1, Math.floor((channels * bitsPerSample) / 8));
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + safeBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(safeBytes, 40);
  return header;
}

/**
 * @param {string} wavPath
 * @param {{sampleRate?: number, channels?: number, bitsPerSample?: number, fsImpl?: typeof fs}} [options]
 */
export function createWavWriter(wavPath, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const format = {
    sampleRate: Number(options.sampleRate) || 16000,
    channels: Number(options.channels) || 1,
    bitsPerSample: Number(options.bitsPerSample) || 16,
  };

  const fd = fsImpl.openSync(wavPath, 'w');
  let dataBytes = 0;
  let closed = false;
  let writeError = null;
  let finalResult = null;

  try {
    const header = buildHeader(0, format);
    fsImpl.writeSync(fd, header, 0, header.length, 0);
  } catch (error) {
    try { fsImpl.closeSync(fd); } catch (_) {}
    throw error;
  }

  function write(chunk) {
    if (closed || !chunk || chunk.length === 0) return false;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const position = WAV_HEADER_BYTES + dataBytes;
        const written = fsImpl.writeSync(fd, chunk, offset, chunk.length - offset, position);
        if (!written || written < 0) throw new Error('WAV 写入返回空结果');
        offset += written;
        dataBytes += written;
      }
      return true;
    } catch (error) {
      writeError = error;
      return false;
    }
  }

  function finalize({ deleteFile = false } = {}) {
    if (finalResult) return finalResult;
    closed = true;

    try {
      if (!deleteFile) {
        const header = buildHeader(dataBytes, format);
        fsImpl.writeSync(fd, header, 0, header.length, 0);
      }
    } catch (error) {
      writeError = writeError || error;
    } finally {
      try { fsImpl.closeSync(fd); } catch (_) {}
    }

    if (deleteFile) {
      try { fsImpl.unlinkSync(wavPath); } catch (_) {}
    }

    finalResult = {
      wavPath,
      dataBytes,
      deleted: Boolean(deleteFile),
      error: writeError ? String(writeError.message || writeError) : null,
    };
    return finalResult;
  }

  return {
    write,
    finalize,
    get wavPath() { return wavPath; },
    get dataBytes() { return dataBytes; },
    get closed() { return closed; },
    get error() { return writeError; },
  };
}
