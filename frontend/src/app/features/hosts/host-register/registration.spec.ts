import {
  type RegistrationForm,
  addressList,
  bmcHostOf,
  caSecretFor,
  entryProblem,
  emptyForm,
  hostObject,
  insecureTransport,
  secretNameFor,
  validate,
} from './registration';

const filled = (over: Partial<RegistrationForm> = {}): RegistrationForm => ({
  ...emptyForm('lab'),
  name: 'cp0',
  address: 'https://10.0.0.5',
  username: 'root',
  password: 'calvin-example',
  bmcAddresses: '10.0.0.5',
  ...over,
});

describe('registration', () => {
  it('accepts a complete form', () => {
    expect(validate(filled())).toEqual({});
  });

  it('builds a PhysicalHost without credentials', () => {
    const h = hostObject(filled({ tls: 'ca', caSecret: 'bmc-ca' })) as unknown as {
      spec: { redfishConnection: Record<string, unknown> };
      metadata: { name: string; namespace: string };
    };
    expect(h.metadata).toEqual({ name: 'cp0', namespace: 'lab' });
    expect(h.spec.redfishConnection).toEqual({
      address: 'https://10.0.0.5',
      credentialsSecretRef: 'cp0-bmc',
      caBundleSecretRef: 'bmc-ca',
    });
    expect(JSON.stringify(h)).not.toContain('calvin-example');
    expect(JSON.stringify(h)).not.toContain('root');
  });

  it('marks insecure transport for http and skipped verification', () => {
    expect(insecureTransport(filled())).toBe(false);
    expect(insecureTransport(filled({ address: 'http://10.0.0.5' }))).toBe(true);
    expect(insecureTransport(filled({ tls: 'insecure' }))).toBe(true);
    const h = hostObject(filled({ tls: 'insecure' })) as unknown as {
      spec: { redfishConnection: Record<string, unknown> };
    };
    expect(h.spec.redfishConnection['insecureSkipVerify']).toBe(true);
  });

  it('derives names and address lists', () => {
    expect(secretNameFor(filled())).toBe('cp0-bmc');
    expect(secretNameFor(filled({ secretName: 'custom' }))).toBe('custom');
    expect(addressList(filled({ bmcAddresses: '10.0.0.5, bmc.lab  10.1.0.0/24' }))).toEqual([
      '10.0.0.5',
      'bmc.lab',
      '10.1.0.0/24',
    ]);
    expect(bmcHostOf('https://bmc-01.lab.example:8443/redfish')).toBe('bmc-01.lab.example');
    expect(bmcHostOf('ftp://x')).toBeNull();
  });

  it('explains what is wrong', () => {
    expect(validate(filled({ name: 'CP0' })).name).toBeDefined();
    expect(validate(filled({ address: 'https://user@10.0.0.5' })).address).toBeDefined();
    expect(validate(filled({ address: 'https://[fd00::1]' })).address).toBeDefined();
    expect(validate(filled({ password: '' })).password).toBeDefined();
    expect(validate(filled({ bmcAddresses: '' })).bmcAddresses).toBeDefined();
    expect(validate(filled({ bmcAddresses: '*.com' })).bmcAddresses).toBeDefined();
    expect(validate(filled({ bmcAddresses: '10.0.0.6' })).bmcAddresses).toContain('10.0.0.5');
    expect(validate(filled({ tls: 'ca', caSecret: '' })).caSecret).toBeDefined();
  });

  it('needs no credentials when reusing a Secret', () => {
    const f = filled({
      credentials: 'existing',
      secretName: 'shared-bmc',
      username: '',
      password: '',
      bmcAddresses: '',
    });
    expect(validate(f)).toEqual({});
    expect(secretNameFor(f)).toBe('shared-bmc');
  });

  it('applies no TLS settings to an http:// address', () => {
    const f = filled({ address: 'http://10.0.0.5', tls: 'ca', caSecret: '' });
    expect(validate(f)).toEqual({});
    expect(caSecretFor(f)).toBe('');
    const h = hostObject(filled({ address: 'http://10.0.0.5', tls: 'insecure' })) as unknown as {
      spec: { redfishConnection: Record<string, unknown> };
    };
    expect(h.spec.redfishConnection).toEqual({
      address: 'http://10.0.0.5',
      credentialsSecretRef: 'cp0-bmc',
    });
    expect(insecureTransport(f)).toBe(true);
  });

  it('refuses address entries Beskar7 would reject', () => {
    expect(entryProblem('10.0.0.0/8')).toBeNull();
    expect(entryProblem('fd00::/32')).toBeNull();
    expect(entryProblem('10.0.0.0/4')).toContain('wider than /8');
    expect(entryProblem('fd00::/16')).toContain('wider than /32');
    expect(entryProblem('::ffff:10.0.0.0/104')).toContain('IPv4-mapped');
    expect(entryProblem('*.lab')).toContain('top-level');
    expect(validate(filled({ bmcAddresses: '10.0.0.5, 10.0.0.0/4' })).bmcAddresses).toContain('/4');
  });
});
