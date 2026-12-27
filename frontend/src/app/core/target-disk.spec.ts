import { diskLinkError } from './target-disk';

describe('diskLinkError', () => {
  it('accepts by-id and by-path links of whole disks, and leaves other names alone', () => {
    for (const v of [
      '',
      'sda',
      '/dev/nvme0n1',
      '/dev/disk/by-id/wwn-0x5000c500a1b2c3d4',
      '/dev/disk/by-path/pci-0000:00:1f.2-ata-1.0',
    ]) {
      expect(diskLinkError(v)).toBeUndefined();
    }
  });

  it('refuses links that always fail the run', () => {
    expect(diskLinkError('/dev/disk/by-uuid/1234')).toContain('by-id and by-path');
    expect(diskLinkError('/dev/disk/by-id/')).toContain('by-id and by-path');
    expect(diskLinkError('/dev/disk/by-id/a/b')).toContain('by-id and by-path');
    expect(diskLinkError('/dev/disk/by-id/wwn-0x5-part1')).toContain('partition');
  });
});
