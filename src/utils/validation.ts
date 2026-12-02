/**
 * Input checks for the Create and Manage tabs. Every value here ends up in
 * dnsmasq.conf (comma-separated fields) or in an object name, so anything that
 * does not match is refused before Create or Save. Messages are i18n keys: the
 * tabs show them with t(msg.key, msg.values).
 */
import { DhcpReservation, cidrToNetmask, ipInSubnet, ipToNum, isIpv4, numToIp } from './dhcp-server';

export type Msg = { key: string; values?: Record<string, string> };

const MAC = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
/** dnsmasq lease time: seconds, or a number with s/m/h/d/w, or "infinite". */
const LEASE = /^(infinite|[1-9]\d*[smhdwSMHDW]?)$/;
const DNS1123_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

const INVALID_IP: Msg = { key: 'Enter a valid IPv4 address, for example 192.0.2.10.' };
const REQUIRED: Msg = { key: 'This field is required.' };

export function isMac(mac: string): boolean {
  return MAC.test(mac);
}

/** Empty means the default (12h). */
export function validateLeaseTime(lease: string): Msg | undefined {
  if (!lease.trim() || LEASE.test(lease.trim())) return undefined;
  return { key: 'Use a number of seconds, a number with s, m, h, d or w (for example 12h), or infinite.' };
}

/** The server name is the Deployment, ConfigMap and app.kubernetes.io/instance label value. */
export function validateServerName(name: string, takenInNamespace: string[] = []): Msg | undefined {
  const n = name.trim();
  if (!n) return REQUIRED;
  if (n.length > 63 || !DNS1123_SUBDOMAIN.test(n)) {
    return { key: 'Use at most 63 lowercase letters, digits, dots or hyphens, starting and ending with a letter or digit.' };
  }
  if (takenInNamespace.includes(n)) return { key: 'A DHCP server with this name already exists in this namespace.' };
  return undefined;
}

export function validateHostname(hostname: string): Msg | undefined {
  if (!hostname) return undefined;
  if (hostname.length > 253 || !HOSTNAME.test(hostname)) {
    return { key: 'Use letters, digits and hyphens, with dots between labels (no commas or spaces).' };
  }
  return undefined;
}

export type DhcpSettings = {
  /** Empty in the Manage tab when the Deployment does not record it. */
  serverIp: string;
  prefix: number;
  poolStart: string;
  poolEnd: string;
  gateway: string;
  /** Comma-separated, as typed. */
  dnsServers: string;
  leaseTime: string;
};

export type DhcpSettingsErrors = Partial<Record<keyof DhcpSettings, Msg>>;

type Subnet = { serverIp: string; netmask: string; cidr: string };

function subnetOf(serverIp: string, prefix: number): Subnet | null {
  if (!isIpv4(serverIp) || !Number.isInteger(prefix) || prefix < 1 || prefix > 30) return null;
  const netmask = cidrToNetmask(prefix);
  const network = (ipToNum(serverIp) & ipToNum(netmask)) >>> 0;
  return { serverIp, netmask, cidr: `${numToIp(network)}/${prefix}` };
}

/** An address clients can use: inside the subnet, not its network or broadcast address. */
function checkHostAddress(ip: string, subnet: Subnet | null): Msg | undefined {
  if (!isIpv4(ip)) return INVALID_IP;
  if (!subnet) return undefined;
  if (!ipInSubnet(ip, subnet.serverIp, subnet.netmask)) {
    return { key: 'Must be inside the server subnet {{subnet}}.', values: { subnet: subnet.cidr } };
  }
  const host = ipToNum(ip) & ~ipToNum(subnet.netmask);
  const hostMax = ~ipToNum(subnet.netmask) >>> 0;
  if (host === 0 || host >>> 0 === hostMax) {
    return { key: 'The network and broadcast addresses of {{subnet}} cannot be used.', values: { subnet: subnet.cidr } };
  }
  return undefined;
}

const inRange = (ip: string, start: string, end: string) =>
  ipToNum(ip) >= ipToNum(start) && ipToNum(ip) <= ipToNum(end);

/**
 * Errors block Create and Save: they would break dnsmasq (it refuses to start on
 * a reversed range), inject config syntax, or give a pool dnsmasq cannot serve.
 * @param requireServerIp false in the Manage tab: the server IP is not editable
 *   there, and subnet checks are skipped when the Deployment does not record it.
 */
export function validateDhcpSettings(s: DhcpSettings, requireServerIp = true): DhcpSettingsErrors {
  const e: DhcpSettingsErrors = {};

  if (!Number.isInteger(s.prefix) || s.prefix < 1 || s.prefix > 30) {
    e.prefix = { key: 'Prefix length must be a whole number from 1 to 30.' };
  }
  if (!s.serverIp) {
    if (requireServerIp) e.serverIp = REQUIRED;
  } else if (!isIpv4(s.serverIp)) {
    e.serverIp = INVALID_IP;
  }
  const subnet = e.prefix || e.serverIp ? null : subnetOf(s.serverIp, s.prefix);
  if (subnet) e.serverIp = checkHostAddress(s.serverIp, subnet);

  e.poolStart = s.poolStart ? checkHostAddress(s.poolStart, subnet) : REQUIRED;
  e.poolEnd = s.poolEnd ? checkHostAddress(s.poolEnd, subnet) : REQUIRED;
  if (!e.poolStart && !e.poolEnd && ipToNum(s.poolStart) > ipToNum(s.poolEnd)) {
    e.poolEnd = { key: 'The pool end must not be lower than the pool start.' };
  }

  if (s.gateway && !isIpv4(s.gateway)) e.gateway = INVALID_IP;

  const dns = s.dnsServers.split(',').map((d) => d.trim()).filter(Boolean);
  if (dns.some((d) => !isIpv4(d))) e.dnsServers = { key: 'Enter IPv4 addresses separated by commas, or leave empty.' };

  e.leaseTime = validateLeaseTime(s.leaseTime);

  for (const k of Object.keys(e) as Array<keyof DhcpSettings>) if (!e[k]) delete e[k];
  return e;
}

/**
 * Warnings do not block Save: servers created by earlier releases may have these
 * and still hand out leases (dnsmasq checks an address with a ping before leasing
 * it), but they are worth fixing. Only for fields without an error.
 */
export function dhcpSettingsWarnings(s: DhcpSettings, errors: DhcpSettingsErrors): DhcpSettingsErrors {
  const w: DhcpSettingsErrors = {};
  const subnet = errors.prefix || errors.serverIp || !s.serverIp ? null : subnetOf(s.serverIp, s.prefix);
  const poolOk = !errors.poolStart && !errors.poolEnd;
  if (poolOk && subnet && inRange(s.serverIp, s.poolStart, s.poolEnd)) {
    w.poolStart = { key: 'The pool includes the server IP {{ip}}. Keep the server IP outside the pool.', values: { ip: s.serverIp } };
  }
  if (s.gateway && !errors.gateway) {
    const where = checkHostAddress(s.gateway, subnet);
    if (where) w.gateway = where;
    else if (s.gateway === s.serverIp) w.gateway = { key: 'The gateway is the DHCP server itself, which does not route traffic.' };
    else if (poolOk && inRange(s.gateway, s.poolStart, s.poolEnd)) {
      w.gateway = { key: 'The gateway is inside the pool. Keep it outside the pool so it is never leased.' };
    }
  }
  return w;
}

export type ReservationErrors = Partial<Record<'mac' | 'ip' | 'hostname', Msg>>;

type ReservationContext = { serverIp: string; prefix: number; gateway: string };

export function validateReservation(r: DhcpReservation, ctx: ReservationContext): ReservationErrors {
  const e: ReservationErrors = {};
  if (!r.mac) e.mac = REQUIRED;
  else if (!isMac(r.mac)) e.mac = { key: 'Enter a MAC address like aa:bb:cc:dd:ee:ff.' };
  if (!r.ip) e.ip = REQUIRED;
  else {
    const ipErr = checkHostAddress(r.ip, subnetOf(ctx.serverIp, ctx.prefix));
    if (ipErr) e.ip = ipErr;
    else if (r.ip === ctx.serverIp) e.ip = { key: 'This is the DHCP server IP.' };
    else if (r.ip === ctx.gateway) e.ip = { key: 'This is the gateway IP.' };
  }
  const hostErr = validateHostname(r.hostname || '');
  if (hostErr) e.hostname = hostErr;
  return e;
}

/** Per-reservation errors, including duplicates (dnsmasq refuses to start on a duplicate dhcp-host IP). */
export function validateReservations(list: DhcpReservation[], ctx: ReservationContext): ReservationErrors[] {
  return list.map((r, i) => {
    const e = validateReservation(r, ctx);
    const earlier = list.slice(0, i);
    if (!e.mac && earlier.some((o) => o.mac.toLowerCase() === r.mac.toLowerCase())) {
      e.mac = { key: 'Another reservation uses this MAC address.' };
    }
    if (!e.ip && earlier.some((o) => o.ip === r.ip)) e.ip = { key: 'Another reservation uses this IP address.' };
    return e;
  });
}

export const hasErrors = (e: object | object[]): boolean =>
  Array.isArray(e) ? e.some((x) => Object.keys(x).length > 0) : Object.keys(e).length > 0;
