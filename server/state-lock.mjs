import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// The local kernel releases this exclusive endpoint if its owner exits.
// A port collision only serializes unrelated directories or causes a timeout.
export async function withStateLock(dataDir, operation) {
  const stat = fs.statSync(dataDir, { bigint: true });
  const identity = stat.ino ? stat.dev + '/' + stat.ino : fs.realpathSync.native(dataDir);
  const digest = crypto.createHash('sha256').update(identity).digest();
  const port = 30000 + digest.readUInt32BE() % 30000;
  const deadline = Date.now() + 5000;
  const lock = net.createServer(socket => socket.destroy());
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        lock.once('error', reject);
        lock.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
          lock.off('error', reject);
          resolve();
        });
      });
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      lock.removeAllListeners('listening');
      if (Date.now() >= deadline) throw new Error('学习数据写入锁暂时不可用，请稍后重试');
      await delay(10 + Math.random() * 30);
    }
  }
  try { return await operation(); }
  finally { await new Promise(resolve => lock.close(resolve)); }
}