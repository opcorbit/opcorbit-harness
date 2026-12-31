import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const allocatedPorts = new Set<number>();

export interface PortTempSlot {
  slotIndex: number;
  port: number;
  tmpDir: string;
  release(): Promise<void>;
}

export class PortTempAllocator {
  constructor(private readonly tempRoot: string, private readonly portRangeBase: number,
    private readonly portStride: number, private readonly slotCount: number) {
    if (![portRangeBase, portStride, slotCount].every(Number.isSafeInteger) ||
      portRangeBase < 1 || portStride < 1 || slotCount < 1 || portRangeBase + (slotCount - 1) * portStride > 65_535) {
      throw new RangeError('Invalid slot port range');
    }
  }

  async acquire(slotIndex: number): Promise<PortTempSlot | null> {
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= this.slotCount) {
      throw new RangeError('Invalid slot index');
    }
    const port = this.portRangeBase + slotIndex * this.portStride;
    if (allocatedPorts.has(port)) return null;
    allocatedPorts.add(port);
    try {
      await mkdir(this.tempRoot, { recursive: true });
      const tmpDir = await mkdtemp(join(this.tempRoot, `mip-slot-${slotIndex}-`));
      let released = false;
      return {
        slotIndex, port, tmpDir,
        async release() {
          if (released) return;
          released = true;
          try {
            await rm(tmpDir, { recursive: true, force: true });
          } finally {
            allocatedPorts.delete(port);
          }
        },
      };
    } catch (error) {
      allocatedPorts.delete(port);
      throw error;
    }
  }
}
