import { Placeholders, canonicalIPv6 } from './placeholders';

function known(): Placeholders {
  const p = new Placeholders(true);
  p.know('namespace', 'metal');
  p.know('host', 'worker-01');
  p.know('host', 'worker-01-b');
  p.know('person', 'Jane Doe');
  p.address('bmc-01.example.test');
  p.address('10.1.2.3');
  return p;
}

describe('Placeholders', () => {
  it('gives the same value the same placeholder in fields and texts', () => {
    const p = known();
    expect(p.name('host', 'worker-01')).toBe('<host-1>');
    expect(p.text('Host metal/worker-01-b, then worker-01. Asked by Jane Doe')).toBe(
      'Host <namespace-1>/<host-2>, then <host-1>. Asked by <person-1>',
    );
    expect(p.text('dial tcp 10.1.2.3:443, 10.9.9.9 and BMC-01.example.test.')).toBe(
      'dial tcp <ip-1>:443, <ip-2> and <address-1>.',
    );
  });

  it('replaces whole names only, also where they are joined by dots', () => {
    const p = known();
    expect(p.text('my-worker-01 worker-011 worker-01.metal.svc')).toBe(
      'my-worker-01 worker-011 <host-1>.<namespace-1>.svc',
    );
    p.know('cluster', 'cluster');
    expect(p.text('physicalhost.infrastructure.cluster.x-k8s.io')).toBe(
      'physicalhost.infrastructure.cluster.x-k8s.io',
    );
  });

  it('gives a name that several kinds share one of its own in texts', () => {
    const p = known();
    p.know('cluster', 'worker-01');
    expect(p.name('cluster', 'worker-01')).toBe('<cluster-1>');
    expect(p.text('worker-01')).toBe('<name-1>');
    expect(p.alias('cluster', 'worker-01')).toBe('<name-1>');
    expect(p.alias('namespace', 'metal')).toBeUndefined();
  });

  it('compares addresses in one spelling and keeps those that name nobody', () => {
    const p = new Placeholders(true);
    expect(p.mac('AA-BB-CC-DD-EE-01')).toBe('<mac-1>');
    expect(p.text('from aa:bb:cc:dd:ee:01')).toBe('from <mac-1>');
    expect(p.address('[fd00:0:0::1]:8443')).toBe('<ip-1>:8443');
    expect(p.text('dial [fd00::1]:443 or FD00::1.')).toBe('dial [<ip-1>]:443 or <ip-1>.');
    expect(p.address('10.0.0.0/8')).toBe('<ip-2>/8');
    for (const s of ['0.0.0.0/0', '127.0.0.1:8080', '::/0', ':8081', '[::1]:80', '::']) {
      expect(p.address(s) === s || p.text(s) === s, s).toBe(true);
      expect(p.text(s)).toBe(s);
    }
    for (const s of ['at 12:30:45', '0000:3b:00.0', 'v1.31.2', '1.2.3.4.5', '999.1.1.1']) {
      expect(p.text(s)).toBe(s);
    }
    expect(canonicalIPv6('12:30:45')).toBeUndefined();
  });

  it('replaces the parts of a URL one by one', () => {
    const p = known();
    p.knowSerial('ABC12345');
    expect(p.text('get https://10.1.2.3:8443/redfish/v1/Systems/ABC12345: 503')).toBe(
      'get https://<ip-1>:8443/redfish/v1/Systems/<serial-1>: 503',
    );
    expect(p.url('https://files.corp.test/customer/node.raw')).toBe(
      'https://<address-2>/…/node.raw',
    );
    expect(p.url('oci://bmc-01.example.test/team/worker-01:v2')).toBe(
      'oci://<address-1>/…/<host-1>:v2',
    );
    expect(p.text('Expected provider ID b7://metal/worker-01')).toBe(
      'Expected provider ID b7://<namespace-1>/<host-1>',
    );
    expect(p.url('https://[redacted]@10.1.2.3')).toBe('https://[redacted]@<ip-1>');
  });

  it('keeps local disk paths and no identifiers', () => {
    const p = new Placeholders(true);
    for (const s of [
      '/dev/sda',
      '/dev/disk/by-path/pci-0000:3b:00.0-nvme-1',
      '/dev/disk/by-path/pci-0000:00:1f.2-ata-1',
    ]) {
      expect(p.disk(s)).toBe(s);
    }
    expect(p.disk('/dev/disk/by-id/wwn-0x5000')).toBe('/dev/disk/by-id/<disk-1>');
    expect(p.disk('/dev/disk/by-path/ip-10.0.0.1:3260-iscsi-iqn.a-lun-0')).toBe(
      '/dev/disk/by-path/<disk-2>',
    );
    expect(p.disk('/dev/disk/by-path/pci-0000:3b:00.0-fc-0x5006016844602198-lun-0')).toBe(
      '/dev/disk/by-path/<disk-3>',
    );
    expect(p.text('no /dev/disk/by-id/wwn-0x5000, only /dev/sda')).toBe(
      'no /dev/disk/by-id/<disk-1>, only /dev/sda',
    );
    expect(p.interface('eth0')).toBe('eth0');
    expect(p.interface('enxaabbccddee01')).toBe('<interface-1>');
  });

  it('keeps serial numbers that are none, and short ones out of texts', () => {
    const p = new Placeholders(true);
    expect(p.serial('To be filled by O.E.M.')).toBe('To be filled by O.E.M.');
    p.knowSerial('42');
    expect(p.serial('42')).toBe('<serial-1>');
    expect(p.text('42 times')).toBe('42 times');
  });

  it('changes nothing when it is off', () => {
    const p = new Placeholders(false);
    p.know('host', 'a');
    expect(
      p.name('host', 'a') +
        p.address('10.1.1.1') +
        p.url('https://a.test/b/c') +
        p.text('a 10.1.1.1'),
    ).toBe('a10.1.1.1https://a.test/b/ca 10.1.1.1');
  });
});
