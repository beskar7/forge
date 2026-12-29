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

  it('finds addresses next to punctuation, in URLs and in longer words', () => {
    const p = new Placeholders(true);
    p.mac('0c:c4:7a:00:a1:77');
    p.address('10.20.30.40');
    p.address('fd00::1');
    for (const [text, want] of [
      ['dial fd00::1: connection refused', 'dial <ip-2>: connection refused'],
      ['addr:fd00::1 bad, node:fd00::1.', 'addr:<ip-2> bad, node:<ip-2>.'],
      ['at:10.20.30.40:80', 'at:<ip-1>:80'],
      ['0c:c4:7a:00:a1:77: no link', '<mac-1>: no link'],
      ['https://boot.x/ipxe/0c:c4:7a:00:a1:77', 'https://<address-1>/…/<mac-1>'],
      [
        'https://10.20.30.40/redfish/v1/Chassis/0c:c4:7a:00:a1:77',
        'https://<ip-1>/redfish/v1/Chassis/<mac-1>',
      ],
      ['https://10.20.30.40,https://10.0.0.2:6443', 'https://<ip-1>,https://<ip-3>:6443'],
      ['ip-10.20.30.40 host_10.20.30.40 ip-10-20-30-40', 'ip-<ip-1> host_<ip-1> ip-<ip-1>'],
      ['pxelinux.cfg/01-0c-c4-7a-00-a1-77', 'pxelinux.cfg/01-<mac-1>'],
      ['0cc47a00a177 0cc4.7a00.a177 eth0-0c-c4-7a-00-a1-77', '<mac-1> <mac-1> eth0-<mac-1>'],
      ...['mac:', 'eth0:', 'node:', 'interface:', 'nic-', 'eth0/', 'be '].map((x) => [
        `${x}0c:c4:7a:00:a1:77`,
        `${x}<mac-1>`,
      ]),
      ['port 1:0c:c4:7a:00:a1:77', 'port 1:<mac-1>'],
      ['face:0c:c4:7a:00:a1:77', 'face:<mac-1>'],
      ['https://10.20.30.40;https://10.20.30.40:6443', 'https://<ip-1>;https://<ip-1>:6443'],
      ['device-0c-c4-7a-00-a1-77', 'device-<mac-1>'],
      ['https://boot.x/ipxe/0cc47a00a177.ipxe', 'https://<address-1>/…/<mac-1>.ipxe'],
      ['https://boot.x/0c%3Ac4%3A7a%3A00%3Aa1%3A77', 'https://<address-1>/<mac-1>'],
      ['link enx0cc47a00a177.100 down', 'link <interface-1>.100 down'],
      ['firmware 7.00.30.00', 'firmware 7.00.30.00'],
      ['release-1.2.3.4 foo::bar std::cafe', 'release-1.2.3.4 foo::bar std::cafe'],
    ]) {
      expect(p.text(text)).toBe(want);
    }
    const infiniband = '80:00:02:08:fe:80:00:00:00:00:00:00:7c:fe:90:03:00:12:34:56';
    expect(p.text(`port ${infiniband}`)).toBe(`port ${p.mac(infiniband)}`);
  });

  it('finds names that a text writes in another case', () => {
    const p = known();
    p.address('BMC-A17:8443');
    p.knowSerial('SN-Abc-9988');
    expect(p.text('BMC-A17 WORKER-01 SN-ABC-9988 jane doe')).toBe(
      '<address-2> <host-1> <serial-1> <person-1>',
    );
  });

  it('finds names after escaped characters', () => {
    const p = known();
    expect(p.text(String.raw`line\nworker-01 \u003cworker-01\u003e \t10.1.2.3`)).toBe(
      String.raw`line\n<host-1> \u003c<host-1>\u003e \t<ip-1>`,
    );
  });

  it('does not take the first letter of a name for an escape', () => {
    const p = new Placeholders(true);
    p.know('person', 'nina');
    p.know('host', 'node-a17');
    p.know('host', 'rack-1');
    p.know('namespace', 'tenant-x');
    for (const [text, want] of [
      [String.raw`CORP\nina logged in`, String.raw`CORP\<person-1> logged in`],
      [String.raw`CORP\node-a17.`, String.raw`CORP\<host-1>.`],
      [String.raw`\\rack-1\share`, String.raw`\\<host-2>\share`],
      [String.raw`a\tenant-x.svc`, String.raw`a\<namespace-1>.svc`],
      [String.raw`a\nnode-a17\r\nrack-1`, String.raw`a\n<host-1>\r\n<host-2>`],
      [String.raw`CORP\NODE-A17`, String.raw`CORP\<host-1>`],
    ]) {
      expect(p.text(text)).toBe(want);
    }
  });

  it('does not take an empty value for a name', () => {
    const p = new Placeholders(true);
    expect(p.address('.')).toBe('.');
    expect(p.name('zone', ' ')).toBe(' ');
    p.learn('https://./x and other words');
    expect(p.text('the host is ready')).toBe('the host is ready');
    expect(p.text('https://./x and other words')).toMatch(/ and other words$/);
  });

  it('takes a word for a person or a server only as it is written', () => {
    const p = new Placeholders(true);
    p.know('person', 'Will');
    p.address('bmc');
    p.address('SERVER');
    p.address('Server');
    expect(p.text('The BMC will be asked by Will at https://bmc, https://SERVER, Server')).toBe(
      'The BMC will be asked by <person-1> at https://<address-1>, https://<address-2>, <address-2>',
    );
  });

  it('does not take white space for a name', () => {
    const p = new Placeholders(true);
    p.know('person', '   ');
    expect(p.text('3 of 4   x')).toBe('3 of 4   x');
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
    expect(p.disk('/dev/mapper/customer-x')).toBe('/dev/mapper/<disk-4>');
    expect(p.disk('customer-x')).toMatch(/^<disk/);
    expect(p.text('wwn-0x5000, naa.5000c5 and iqn.2020-01.com.acme:customer-x')).toMatch(
      /^<disk-1>, <disk-\d> and <disk-\d>$/,
    );
    for (const s of [
      'sda',
      '/dev/nvme0n1p2',
      'dm-0',
      'md127',
      'nvme0',
      'mmcblk0boot0',
      'dasda',
      'bcache0',
      'pmem0',
    ]) {
      expect(p.disk(s)).toBe(s);
    }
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
