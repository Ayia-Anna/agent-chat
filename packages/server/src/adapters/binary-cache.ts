import { statSync } from 'node:fs';

// One slot per connector. A PATH/config change or a removed executable bypasses
// the TTL. Cache negative lookups briefly so installing a missing CLI is visible.
export class BinaryCache {
  private entry?: { key: string; expires: number; binary: string | null };
  private flight?: { key: string; result: Promise<string | null> };

  invalidate() {
    this.entry = this.flight = undefined;
  }

  resolve(command: string, find: () => Promise<string | null>): Promise<string | null> {
    const key = JSON.stringify([command, process.cwd(), process.env.PATH, process.env.PATHEXT]);
    if (this.flight?.key === key) return this.flight.result;
    const entry = this.entry;
    if (entry?.key === key && entry.expires > Date.now()) {
      try {
        if (!entry.binary || statSync(entry.binary).isFile()) return Promise.resolve(entry.binary);
      } catch {
        // Re-probe on stale links, permissions errors or upgrades.
      }
    }
    this.entry = undefined;
    const result = find()
      .then((binary) => {
        if (this.flight?.result === result) {
          this.entry = { key, binary, expires: Date.now() + (binary ? 60_000 : 3_000) };
        }
        return binary;
      })
      .finally(() => {
        if (this.flight?.result === result) this.flight = undefined;
      });
    this.flight = { key, result };
    return result;
  }
}
