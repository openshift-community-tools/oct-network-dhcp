import { describe, expect, it } from 'vitest';

import {
  DhcpSettings,
  dhcpSettingsWarnings,
  hasErrors,
  isMac,
  validateDhcpSettings,
  validateHostname,
  validateLeaseTime,
  validateReservation,
  validateReservations,
  validateServerName,
} from '../validation';

const good: DhcpSettings = {
  serverIp: '192.0.2.2',
  prefix: 24,
  poolStart: '192.0.2.10',
  poolEnd: '192.0.2.254',
  gateway: '192.0.2.1',
  dnsServers: '',
  leaseTime: '12h',
};
const errs = (patch: Partial<DhcpSettings>, requireServerIp = true) =>
  validateDhcpSettings({ ...good, ...patch }, requireServerIp);

describe('validateDhcpSettings (M-DHCP-4)', () => {
  it('accepts a normal configuration', () => {
    expect(errs({})).toEqual({});
    expect(errs({ dnsServers: '192.0.2.53, 198.51.100.53', gateway: '' })).toEqual({});
  });

  it('requires a valid server IP that is a host address', () => {
    expect(errs({ serverIp: '' }).serverIp?.key).toBe('This field is required.');
    expect(errs({ serverIp: '192.0.2.300' }).serverIp?.key).toMatch(/valid IPv4/);
    expect(errs({ serverIp: '192.0.2.0', poolStart: '192.0.2.10' }).serverIp?.key).toMatch(/network and broadcast/);
    expect(errs({ serverIp: '192.0.2.255', poolEnd: '192.0.2.254' }).serverIp?.key).toMatch(/network and broadcast/);
  });

  it('limits the prefix to 1-30', () => {
    expect(errs({ prefix: 31 }).prefix).toBeDefined();
    expect(errs({ prefix: 0 }).prefix).toBeDefined();
    expect(errs({ prefix: 24.5 }).prefix).toBeDefined();
    expect(errs({ prefix: 16, poolEnd: '192.0.255.254' })).toEqual({});
  });

  it('keeps the pool inside the subnet, ordered, and away from network/broadcast', () => {
    expect(errs({ poolStart: '' }).poolStart?.key).toBe('This field is required.');
    expect(errs({ poolStart: '198.51.100.10' }).poolStart).toEqual({
      key: 'Must be inside the server subnet {{subnet}}.',
      values: { subnet: '192.0.2.0/24' },
    });
    expect(errs({ poolEnd: '192.0.2.255' }).poolEnd?.key).toMatch(/network and broadcast/);
    expect(errs({ poolStart: '192.0.2.100', poolEnd: '192.0.2.50' }).poolEnd?.key).toMatch(/must not be lower/);
    expect(errs({ poolStart: '192.0.2.50', poolEnd: '192.0.2.50' })).toEqual({});
  });

  it('checks the gateway format; the gateway is optional', () => {
    expect(errs({ gateway: '' }).gateway).toBeUndefined();
    expect(errs({ gateway: 'x' }).gateway?.key).toMatch(/valid IPv4/);
    expect(errs({ gateway: '192.0.2.1,set:x' }).gateway).toBeDefined();
  });

  it('warns, without blocking, about a server IP or gateway inside the pool and an unreachable gateway', () => {
    const warn = (patch: Partial<DhcpSettings>) => {
      const s = { ...good, ...patch };
      return dhcpSettingsWarnings(s, validateDhcpSettings(s));
    };
    expect(warn({})).toEqual({});
    expect(errs({ serverIp: '192.0.2.100' })).toEqual({});
    expect(warn({ serverIp: '192.0.2.100' }).poolStart?.values).toEqual({ ip: '192.0.2.100' });
    expect(warn({ gateway: '198.51.100.1' }).gateway?.key).toMatch(/inside the server subnet/);
    expect(warn({ gateway: '192.0.2.2' }).gateway?.key).toMatch(/DHCP server itself/);
    expect(warn({ gateway: '192.0.2.200' }).gateway?.key).toMatch(/inside the pool/);
    expect(warn({ gateway: 'x' })).toEqual({});
  });

  it('accepts only IPv4 DNS servers, comma-separated', () => {
    expect(errs({ dnsServers: '192.0.2.53,192.0.2.54' }).dnsServers).toBeUndefined();
    expect(errs({ dnsServers: '192.0.2.53,dhcp-option=3' }).dnsServers).toBeDefined();
    expect(errs({ dnsServers: 'dns.example.com' }).dnsServers).toBeDefined();
  });

  it('skips subnet checks in the Manage tab when the server IP is unknown', () => {
    const e = errs({ serverIp: '', poolStart: '198.51.100.10', poolEnd: '198.51.100.20', gateway: '198.51.100.1' }, false);
    expect(e).toEqual({});
    expect(errs({ serverIp: '', poolStart: 'x' }, false).poolStart).toBeDefined();
  });

  it('validates the lease time', () => {
    expect(errs({ leaseTime: 'forever' }).leaseTime).toBeDefined();
    expect(errs({ leaseTime: '' }).leaseTime).toBeUndefined();
  });
});

describe('validateLeaseTime', () => {
  it.each(['12h', '1d', '30m', '3600', '2w', '45s', 'infinite', '12H'])('accepts %s', (v) => {
    expect(validateLeaseTime(v)).toBeUndefined();
  });
  it.each(['12x', '0', '-1h', '1.5h', '12h,set:x', 'h', 'infinity'])('rejects %s', (v) => {
    expect(validateLeaseTime(v)).toBeDefined();
  });
});

describe('validateServerName', () => {
  it('accepts DNS-1123 names up to 63 characters', () => {
    expect(validateServerName('dhcp-vlan100')).toBeUndefined();
    expect(validateServerName('a'.repeat(63))).toBeUndefined();
    expect(validateServerName('dhcp.vlan100')).toBeUndefined();
  });
  it('rejects empty, too long and invalid names', () => {
    expect(validateServerName('  ')?.key).toBe('This field is required.');
    expect(validateServerName('a'.repeat(64))).toBeDefined();
    for (const bad of ['Dhcp', '-dhcp', 'dhcp-', 'dhcp_1', 'dhcp 1', 'dhcp,1']) {
      expect(validateServerName(bad)).toBeDefined();
    }
  });
  it('rejects a name already used in the namespace', () => {
    expect(validateServerName('dhcp-vlan100', ['dhcp-vlan100'])?.key).toMatch(/already exists/);
    expect(validateServerName('dhcp-vlan100', ['dhcp-other'])).toBeUndefined();
  });
});

describe('reservations (M-DHCP-4)', () => {
  const ctx = { serverIp: '192.0.2.2', prefix: 24, gateway: '192.0.2.1' };

  it('accepts a valid reservation', () => {
    expect(validateReservation({ mac: 'AA:bb:cc:dd:ee:01', ip: '192.0.2.50', hostname: 'vm-1.example' }, ctx)).toEqual({});
    expect(validateReservation({ mac: 'aa:bb:cc:dd:ee:01', ip: '192.0.2.50' }, ctx)).toEqual({});
  });

  it('checks the MAC format', () => {
    expect(isMac('aa:bb:cc:dd:ee:ff')).toBe(true);
    for (const bad of ['aa:bb:cc:dd:ee', 'aa-bb-cc-dd-ee-ff', 'aa:bb:cc:dd:ee:ff,set:x', 'gg:bb:cc:dd:ee:ff']) {
      expect(validateReservation({ mac: bad, ip: '192.0.2.50' }, ctx).mac).toBeDefined();
    }
  });

  it('checks the IP: required, in the subnet, not the server or the gateway', () => {
    expect(validateReservation({ mac: 'aa:bb:cc:dd:ee:ff', ip: '' }, ctx).ip?.key).toBe('This field is required.');
    expect(validateReservation({ mac: 'aa:bb:cc:dd:ee:ff', ip: '198.51.100.5' }, ctx).ip).toBeDefined();
    expect(validateReservation({ mac: 'aa:bb:cc:dd:ee:ff', ip: '192.0.2.2' }, ctx).ip?.key).toMatch(/server IP/);
    expect(validateReservation({ mac: 'aa:bb:cc:dd:ee:ff', ip: '192.0.2.1' }, ctx).ip?.key).toMatch(/gateway/);
    expect(validateReservation({ mac: 'aa:bb:cc:dd:ee:ff', ip: '192.0.2.50,set:x' }, ctx).ip).toBeDefined();
  });

  it('refuses hostnames that would inject dhcp-host fields', () => {
    for (const bad of ['vm,set:evil', 'vm 1', 'vm=1', '-vm', 'vm_1', 'a'.repeat(64)]) {
      expect(validateHostname(bad)).toBeDefined();
    }
    expect(validateHostname('')).toBeUndefined();
    expect(validateHostname('rhel9-vm.example')).toBeUndefined();
  });

  it('flags duplicate MACs and IPs on the later entry', () => {
    const list = [
      { mac: 'aa:bb:cc:dd:ee:01', ip: '192.0.2.50' },
      { mac: 'AA:BB:CC:DD:EE:01', ip: '192.0.2.51' },
      { mac: 'aa:bb:cc:dd:ee:03', ip: '192.0.2.50' },
    ];
    const e = validateReservations(list, ctx);
    expect(e[0]).toEqual({});
    expect(e[1].mac).toBeDefined();
    expect(e[2].ip).toBeDefined();
    expect(hasErrors(e)).toBe(true);
    expect(hasErrors(validateReservations(list.slice(0, 1), ctx))).toBe(false);
  });

  it('a VM reservation with no IP is refused instead of writing an empty dhcp-host field', () => {
    const fromVm = { mac: 'aa:bb:cc:dd:ee:01', ip: '', hostname: 'vm-1', source: 'vm' as const };
    expect(validateReservations([fromVm], ctx)[0].ip?.key).toBe('This field is required.');
  });
});
