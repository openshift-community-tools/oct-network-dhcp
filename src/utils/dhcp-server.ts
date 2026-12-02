/**
 * dnsmasq DHCP server config generation, NAD parsing, VMI discovery,
 * inventory, and IP validation for the Network DHCP tool.
 */

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export type DhcpReservation = {
  mac: string;
  ip: string;
  hostname?: string;
  source?: 'vm' | 'manual';
};

export type DhcpServerConfig = {
  serverIp: string;
  netmask: string;
  poolStart: string;
  poolEnd: string;
  leaseTime: string;
  gateway: string;
  dnsServers: string[];
  reservations: DhcpReservation[];
};

export type NetworkAttachmentDefinitionKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  spec?: {
    config?: string;
  };
};

export type VirtualMachineInstanceKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace: string;
    labels?: Record<string, string>;
  };
  spec?: {
    networks?: Array<{
      name: string;
      multus?: {
        networkName: string;
      };
    }>;
  };
  status?: {
    interfaces?: Array<{
      name: string;
      mac?: string;
      ipAddress?: string;
    }>;
  };
};

export type NamespaceKind = {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    labels?: Record<string, string>;
  };
};

export type DhcpServerInventoryItem = {
  name: string;
  namespace: string;
  nadName: string;
  nadNamespace: string;
  config: DhcpServerConfig | null;
  podStatus: string;
  deploymentName: string;
  configMapName: string;
  /** Only a ConfigMap is left (a create or delete did not finish): no Deployment. */
  incomplete?: boolean;
};

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const MANAGED_BY = 'oct-network-dhcp';
/** Ownership label (as the storefront sets it), so the optional admission policy pack applies to these objects. */
export const EXTENSION_LABEL = 'communitytools.io/extension';
export const DHCP_SCC = 'oct-dhcp-netraw';
export const DHCP_SCC_CLUSTERROLE = 'oct-dhcp-netraw-use';
const DHCP_SERVER_IMAGE = 'quay.io/openshift-community-tools/oct-network-dhcp-server:1.0.1-ocp4.22';

/* ------------------------------------------------------------------ */
/*  IP validation helpers                                              */
/* ------------------------------------------------------------------ */

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIpv4(ip: string): boolean {
  return IPV4.test(ip);
}

export function ipToNum(ip: string): number {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0;
}

export function numToIp(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join('.');
}

export function cidrToNetmask(prefix: number): string {
  if (prefix < 0 || prefix > 32) return '255.255.255.0';
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return numToIp(mask);
}

export function netmaskToCidr(netmask: string): number {
  const num = ipToNum(netmask);
  let bits = 0;
  let val = num;
  while (val & 0x80000000) {
    bits++;
    val = (val << 1) >>> 0;
  }
  return bits;
}

export function ipInSubnet(ip: string, serverIp: string, netmask: string): boolean {
  if (!IPV4.test(ip) || !IPV4.test(serverIp) || !IPV4.test(netmask)) return false;
  const maskNum = ipToNum(netmask);
  return (ipToNum(ip) & maskNum) === (ipToNum(serverIp) & maskNum);
}

export function suggestPool(serverIp: string, netmask: string): { start: string; end: string } {
  if (!IPV4.test(serverIp) || !IPV4.test(netmask)) {
    return { start: '', end: '' };
  }
  const ipNum = ipToNum(serverIp);
  const maskNum = ipToNum(netmask);
  const network = (ipNum & maskNum) >>> 0;
  const broadcast = (network | (~maskNum >>> 0)) >>> 0;
  const hostCount = broadcast - network - 1;

  // No room for a pool next to the server (/31, /32): suggest none.
  if (hostCount < 2) {
    return { start: '', end: '' };
  }

  const startNum = network + 10;
  const endNum = broadcast - 1;
  let start = startNum <= broadcast ? Math.min(startNum, endNum) : network + 2;
  let end = endNum;

  // Keep the server's own address out of the pool: use the larger side of it.
  if (ipNum >= start && ipNum <= end) {
    const below = ipNum - start;
    const above = end - ipNum;
    if (above >= below && above > 0) start = ipNum + 1;
    else if (below > 0) end = ipNum - 1;
    // The pool was only the server's own address (a /30 with the server at .2).
    else return { start: '', end: '' };
  }

  return { start: numToIp(start), end: numToIp(end) };
}

/** The first host address of the server's subnet, unless that is the server itself. */
export function suggestGateway(serverIp: string, netmask = '255.255.255.0'): string {
  if (!IPV4.test(serverIp) || !IPV4.test(netmask)) return '';
  const gateway = numToIp(((ipToNum(serverIp) & ipToNum(netmask)) >>> 0) + 1);
  return gateway === serverIp ? '' : gateway;
}

/* ------------------------------------------------------------------ */
/*  dnsmasq config generation                                          */
/* ------------------------------------------------------------------ */

export function generateDnsmasqConf(config: DhcpServerConfig): string {
  const lines: string[] = [];
  lines.push('interface=net1');
  lines.push('bind-interfaces');
  // DHCP only: no DNS service. Clients get the DNS servers below directly
  // (option 6), and an empty list sends no DNS option instead of this pod's address.
  lines.push('port=0');
  lines.push(`dhcp-range=${config.poolStart},${config.poolEnd},${config.netmask},${config.leaseTime}`);

  if (config.gateway) {
    lines.push(`dhcp-option=3,${config.gateway}`);
  }

  if (config.dnsServers.length > 0) {
    lines.push(`dhcp-option=6,${config.dnsServers.join(',')}`);
  }

  for (const res of config.reservations) {
    const parts = [res.mac, res.ip];
    if (res.hostname) parts.push(res.hostname);
    lines.push(`dhcp-host=${parts.join(',')}`);
  }

  lines.push('dhcp-leasefile=/var/lib/dnsmasq/dnsmasq.leases');

  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ */
/*  dnsmasq config parsing                                             */
/* ------------------------------------------------------------------ */

export function parseDnsmasqConf(conf: string): DhcpServerConfig {
  const config: DhcpServerConfig = {
    serverIp: '',
    netmask: '255.255.255.0',
    poolStart: '',
    poolEnd: '',
    leaseTime: '12h',
    gateway: '',
    dnsServers: [],
    reservations: [],
  };

  const dnsFromOption: string[] = [];
  const dnsFromServer: string[] = [];

  for (const rawLine of conf.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('dhcp-range=')) {
      const parts = line.slice('dhcp-range='.length).split(',');
      if (parts.length >= 2) {
        config.poolStart = parts[0];
        config.poolEnd = parts[1];
      }
      if (parts.length >= 3 && IPV4.test(parts[2])) {
        config.netmask = parts[2];
      }
      if (parts.length >= 4) {
        config.leaseTime = parts[parts.length - 1];
      }
    } else if (line.startsWith('dhcp-option=3,')) {
      config.gateway = line.slice('dhcp-option=3,'.length).trim();
    } else if (line.startsWith('dhcp-option=6,')) {
      const dns = line.slice('dhcp-option=6,'.length).split(',').map((s) => s.trim()).filter(Boolean);
      dnsFromOption.push(...dns);
    } else if (line.startsWith('server=')) {
      dnsFromServer.push(line.slice('server='.length).trim());
    } else if (line.startsWith('dhcp-host=')) {
      const parts = line.slice('dhcp-host='.length).split(',');
      if (parts.length >= 2) {
        const reservation: DhcpReservation = {
          mac: parts[0],
          ip: parts[1],
          source: 'manual',
        };
        if (parts.length >= 3) {
          reservation.hostname = parts[2];
        }
        config.reservations.push(reservation);
      }
    }
  }

  config.dnsServers = dnsFromOption.length > 0 ? dnsFromOption : dnsFromServer;

  return config;
}

/* ------------------------------------------------------------------ */
/*  Resource generation                                                */
/* ------------------------------------------------------------------ */

export function buildDhcpConfigMap(opts: {
  name: string;
  namespace: string;
  nadName: string;
  nadNamespace: string;
  config: DhcpServerConfig;
}): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: {
        'app.kubernetes.io/managed-by': MANAGED_BY,
        [EXTENSION_LABEL]: MANAGED_BY,
        'oct-dhcp/nad-name': opts.nadName,
        'oct-dhcp/nad-namespace': opts.nadNamespace,
      },
    },
    data: {
      'dnsmasq.conf': generateDnsmasqConf(opts.config),
    },
  };
}

export function dhcpServiceAccountName(serverName: string): string {
  return `dhcp-${serverName}`.slice(0, 253);
}

export function dhcpRoleBindingName(serverName: string): string {
  return `${dhcpServiceAccountName(serverName)}-scc`;
}

export function dhcpClusterRoleBindingName(serverName: string, namespace: string): string {
  return `oct-dhcp-${serverName}-${namespace}`.slice(0, 253);
}

export function buildDhcpServiceAccount(opts: {
  name: string;
  namespace: string;
}): Record<string, unknown> {
  const saName = dhcpServiceAccountName(opts.name);
  return {
    apiVersion: 'v1',
    kind: 'ServiceAccount',
    metadata: {
      name: saName,
      namespace: opts.namespace,
      labels: {
        'app.kubernetes.io/managed-by': MANAGED_BY,
        [EXTENSION_LABEL]: MANAGED_BY,
      },
    },
  };
}

export function buildDhcpScc(): Record<string, unknown> {
  return {
    apiVersion: 'security.openshift.io/v1',
    kind: 'SecurityContextConstraints',
    metadata: {
      name: DHCP_SCC,
      labels: {
        'app.kubernetes.io/managed-by': MANAGED_BY,
        [EXTENSION_LABEL]: MANAGED_BY,
      },
    },
    // dnsmasq runs as root with only these three capabilities: it assigns the
    // server address (ip addr add) and answers on UDP 67. Root keeps capabilities
    // it is given directly, so privilege escalation (setuid binaries, file
    // capabilities) is not needed. Running as non-root would need file
    // capabilities in the image, which require privilege escalation.
    allowedCapabilities: ['NET_RAW', 'NET_BIND_SERVICE', 'NET_ADMIN'],
    allowPrivilegeEscalation: false,
    allowPrivilegedContainer: false,
    allowHostDirVolumePlugin: false,
    allowHostIPC: false,
    allowHostNetwork: false,
    allowHostPID: false,
    allowHostPorts: false,
    defaultAddCapabilities: null,
    requiredDropCapabilities: ['MKNOD'],
    fsGroup: { type: 'RunAsAny' },
    runAsUser: { type: 'MustRunAs', uid: 0 },
    seLinuxContext: { type: 'MustRunAs' },
    // Pods using this SCC run with the container runtime's default seccomp filter.
    seccompProfiles: ['runtime/default'],
    supplementalGroups: { type: 'RunAsAny' },
    volumes: ['configMap', 'emptyDir', 'projected', 'secret', 'downwardAPI'],
    users: [],
    groups: [],
  };
}

export function buildDhcpSccClusterRole(): Record<string, unknown> {
  return {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'ClusterRole',
    metadata: {
      name: DHCP_SCC_CLUSTERROLE,
      labels: {
        'app.kubernetes.io/managed-by': MANAGED_BY,
        [EXTENSION_LABEL]: MANAGED_BY,
      },
    },
    rules: [
      {
        apiGroups: ['security.openshift.io'],
        resources: ['securitycontextconstraints'],
        resourceNames: [DHCP_SCC],
        verbs: ['use'],
      },
    ],
  };
}

export function buildDhcpSccRoleBinding(opts: {
  name: string;
  namespace: string;
}): Record<string, unknown> {
  const saName = dhcpServiceAccountName(opts.name);
  // A RoleBinding in the server's namespace: the SCC can only be used by pods there.
  // (Releases up to 1.0.6 created a ClusterRoleBinding; the page replaces those on load.)
  return {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: dhcpRoleBindingName(opts.name),
      namespace: opts.namespace,
      labels: {
        'app.kubernetes.io/managed-by': MANAGED_BY,
        [EXTENSION_LABEL]: MANAGED_BY,
      },
    },
    roleRef: {
      apiGroup: 'rbac.authorization.k8s.io',
      kind: 'ClusterRole',
      name: DHCP_SCC_CLUSTERROLE,
    },
    subjects: [
      {
        kind: 'ServiceAccount',
        name: saName,
        namespace: opts.namespace,
      },
    ],
  };
}

/* ------------------------------------------------------------------ */
/*  Upgrades from earlier releases                                     */
/* ------------------------------------------------------------------ */

type Json = unknown;

/** Compare SCC field values: string lists in any order, object keys in any order, missing equals null. */
function sameValue(a: Json, b: Json): boolean {
  const norm = (v: Json): Json => {
    if (v === undefined || v === null) return null;
    if (Array.isArray(v)) return v.every((x) => typeof x === 'string') ? [...v].sort() : v.map(norm);
    if (typeof v === 'object') {
      const o = v as Record<string, Json>;
      return Object.keys(o).sort().map((k) => [k, norm(o[k])]);
    }
    return v;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

/**
 * JSON patch that brings an existing oct-dhcp-netraw SCC to the current definition
 * (releases up to 1.0.6 allowed privilege escalation, any UID and PVC volumes, and
 * had no communitytools.io/extension label). Empty when it is already current.
 * `users` and `groups` are left alone: they are grants an admin may have added.
 */
export function dhcpSccPatch(current: {
  metadata?: { labels?: Record<string, string> };
  [field: string]: Json;
}): Array<{ op: 'add'; path: string; value: Json }> {
  const want = buildDhcpScc();
  const ops: Array<{ op: 'add'; path: string; value: Json }> = [];
  for (const [field, value] of Object.entries(want)) {
    if (['apiVersion', 'kind', 'metadata', 'users', 'groups'].includes(field)) continue;
    if (!sameValue(current[field], value)) ops.push({ op: 'add', path: `/${field}`, value });
  }
  const wantLabels = (want.metadata as { labels: Record<string, string> }).labels;
  const labels = current.metadata?.labels || {};
  if (Object.entries(wantLabels).some(([k, v]) => labels[k] !== v)) {
    ops.push({ op: 'add', path: '/metadata/labels', value: { ...labels, ...wantLabels } });
  }
  return ops;
}

type PodSpecLike = {
  hostNetwork?: boolean;
  hostPID?: boolean;
  hostIPC?: boolean;
  securityContext?: { runAsUser?: number; runAsNonRoot?: boolean; seccompProfile?: { type?: string } };
  volumes?: Array<Record<string, unknown> & { name: string }>;
  containers?: ContainerLike[];
  initContainers?: ContainerLike[];
};

type ContainerLike = {
  name: string;
  ports?: Array<{ hostPort?: number }>;
  securityContext?: {
    privileged?: boolean;
    allowPrivilegeEscalation?: boolean;
    runAsUser?: number;
    runAsNonRoot?: boolean;
    seccompProfile?: { type?: string };
    capabilities?: { add?: string[] };
  };
};

/**
 * Why a pod spec would not be admitted by the current oct-dhcp-netraw SCC (empty
 * when it would). Unset fields are fine: the SCC fills in UID 0, no privilege
 * escalation and the runtime/default seccomp profile.
 */
export function dhcpSccProblems(spec: PodSpecLike | undefined): string[] {
  const scc = buildDhcpScc() as { allowedCapabilities: string[]; volumes: string[] };
  const problems: string[] = [];
  if (!spec) return problems;
  if (spec.hostNetwork) problems.push('hostNetwork');
  if (spec.hostPID) problems.push('hostPID');
  if (spec.hostIPC) problems.push('hostIPC');
  for (const vol of spec.volumes || []) {
    const type = Object.keys(vol).find((k) => k !== 'name');
    if (type && !scc.volumes.includes(type)) problems.push(`volume ${vol.name} (${type})`);
  }
  const pod = spec.securityContext || {};
  for (const c of [...(spec.initContainers || []), ...(spec.containers || [])]) {
    const sc = c.securityContext || {};
    if (sc.privileged) problems.push(`${c.name}: privileged`);
    if (sc.allowPrivilegeEscalation === true) problems.push(`${c.name}: allowPrivilegeEscalation`);
    const uid = sc.runAsUser ?? pod.runAsUser;
    if (uid !== undefined && uid !== 0) problems.push(`${c.name}: runAsUser ${uid}`);
    if (sc.runAsNonRoot ?? pod.runAsNonRoot) problems.push(`${c.name}: runAsNonRoot`);
    const seccomp = sc.seccompProfile?.type ?? pod.seccompProfile?.type;
    if (seccomp && seccomp !== 'RuntimeDefault') problems.push(`${c.name}: seccomp ${seccomp}`);
    for (const cap of sc.capabilities?.add || []) {
      if (!scc.allowedCapabilities.includes(cap)) problems.push(`${c.name}: capability ${cap}`);
    }
    if ((c.ports || []).some((p) => p.hostPort)) problems.push(`${c.name}: hostPort`);
  }
  return problems;
}

/**
 * Releases up to 1.0.6 bound each server's ServiceAccount with a ClusterRoleBinding
 * (1.0.2: to anyuid). Returns the server it belongs to, or null when the binding is
 * not one of those.
 */
export function legacyCrbServer(crb: {
  metadata: { labels?: Record<string, string> };
  roleRef?: { kind?: string; name?: string };
  subjects?: Array<{ kind?: string; name?: string; namespace?: string }>;
}): { name: string; namespace: string } | null {
  if (crb.metadata.labels?.['app.kubernetes.io/managed-by'] !== MANAGED_BY) return null;
  if (crb.roleRef?.kind !== 'ClusterRole') return null;
  if (![DHCP_SCC_CLUSTERROLE, 'system:openshift:scc:anyuid'].includes(crb.roleRef.name || '')) return null;
  const subject = crb.subjects?.length === 1 ? crb.subjects[0] : undefined;
  if (subject?.kind !== 'ServiceAccount' || !subject.namespace || !subject.name?.startsWith('dhcp-')) return null;
  return { name: subject.name.slice('dhcp-'.length), namespace: subject.namespace };
}

export function buildDhcpDeployment(opts: {
  name: string;
  namespace: string;
  nadName: string;
  nadNamespace: string;
  serverIp: string;
  netmask: string;
  configMapName: string;
  dhcpServerImage?: string;
}): Record<string, unknown> {
  const prefix = netmaskToCidr(opts.netmask);
  const networkAnnotation = JSON.stringify([
    {
      name: opts.nadName,
      namespace: opts.nadNamespace,
      ips: [`${opts.serverIp}/${prefix}`],
    },
  ]);
  const image = opts.dhcpServerImage || DHCP_SERVER_IMAGE;

  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: opts.name,
      namespace: opts.namespace,
      labels: {
        'app.kubernetes.io/managed-by': MANAGED_BY,
        [EXTENSION_LABEL]: MANAGED_BY,
        'oct-dhcp/nad-name': opts.nadName,
        'oct-dhcp/nad-namespace': opts.nadNamespace,
      },
    },
    spec: {
      replicas: 1,
      selector: {
        matchLabels: {
          'app.kubernetes.io/managed-by': MANAGED_BY,
          'app.kubernetes.io/instance': opts.name,
        },
      },
      template: {
        metadata: {
          labels: {
            'app.kubernetes.io/managed-by': MANAGED_BY,
            [EXTENSION_LABEL]: MANAGED_BY,
            'app.kubernetes.io/instance': opts.name,
          },
          annotations: {
            'k8s.v1.cni.cncf.io/networks': networkAnnotation,
          },
        },
        spec: {
          serviceAccountName: dhcpServiceAccountName(opts.name),
          // dnsmasq never calls the Kubernetes API.
          automountServiceAccountToken: false,
          containers: [
            {
              name: 'dnsmasq',
              image,
              env: [
                { name: 'SERVER_IP', value: opts.serverIp },
                { name: 'CIDR_PREFIX', value: String(prefix) },
              ],
              volumeMounts: [
                {
                  name: 'dnsmasq-config',
                  mountPath: '/etc/dnsmasq.d/',
                  readOnly: true,
                },
                {
                  name: 'dnsmasq-leases',
                  mountPath: '/var/lib/dnsmasq/',
                },
              ],
              securityContext: {
                runAsUser: 0,
                allowPrivilegeEscalation: false,
                seccompProfile: { type: 'RuntimeDefault' },
                capabilities: {
                  drop: ['ALL'],
                  add: ['NET_RAW', 'NET_BIND_SERVICE', 'NET_ADMIN'],
                },
              },
              resources: {
                requests: { cpu: '10m', memory: '32Mi' },
                limits: { cpu: '100m', memory: '64Mi' },
              },
            },
          ],
          volumes: [
            {
              name: 'dnsmasq-config',
              configMap: {
                name: opts.configMapName,
              },
            },
            {
              name: 'dnsmasq-leases',
              emptyDir: {},
            },
          ],
        },
      },
    },
  };
}

/* ------------------------------------------------------------------ */
/*  NAD parsing                                                        */
/* ------------------------------------------------------------------ */

export function parseNadBridge(nad: NetworkAttachmentDefinitionKind): {
  bridgeName: string;
  vlanId?: number;
  type?: string;
} {
  if (!nad.spec?.config) return { bridgeName: '' };
  try {
    const parsed = JSON.parse(nad.spec.config);
    return {
      bridgeName: parsed.bridge || '',
      vlanId: parsed.vlan !== undefined ? Number(parsed.vlan) : undefined,
      type: parsed.type || '',
    };
  } catch {
    return { bridgeName: '' };
  }
}

export function isOvnNad(nad: NetworkAttachmentDefinitionKind): boolean {
  if (!nad.spec?.config) return false;
  try {
    const parsed = JSON.parse(nad.spec.config);
    const cniType = (parsed.type || '').toLowerCase();
    return cniType === 'ovn-k8s-cni-overlay' || cniType === 'ovn-cni';
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/*  VM discovery                                                       */
/* ------------------------------------------------------------------ */

export function discoverVmsOnNad(
  vmis: VirtualMachineInstanceKind[],
  nadName: string,
  nadNamespace: string,
): Array<{ vmName: string; vmNamespace: string; mac: string; ip?: string; interfaceName: string }> {
  const results: Array<{
    vmName: string;
    vmNamespace: string;
    mac: string;
    ip?: string;
    interfaceName: string;
  }> = [];

  for (const vmi of vmis) {
    const networks = vmi.spec?.networks || [];
    const statusIfaces = vmi.status?.interfaces || [];

    for (const net of networks) {
      if (!net.multus) continue;
      const multusName = net.multus.networkName;
      const fullNadRef = `${nadNamespace}/${nadName}`;
      if (multusName !== nadName && multusName !== fullNadRef) continue;

      const statusIface = statusIfaces.find((si) => si.name === net.name);
      if (statusIface?.mac) {
        results.push({
          vmName: vmi.metadata.name,
          vmNamespace: vmi.metadata.namespace,
          mac: statusIface.mac,
          ip: statusIface.ipAddress,
          interfaceName: net.name,
        });
      }
    }
  }

  return results;
}

/* ------------------------------------------------------------------ */
/*  Inventory                                                          */
/* ------------------------------------------------------------------ */

type K8sBase = {
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
  };
  data?: Record<string, string>;
  status?: Record<string, unknown>;
};

type PodLike = K8sBase & {
  status?: {
    phase?: string;
  };
};

type DeploymentLike = K8sBase & {
  spec?: {
    template?: {
      metadata?: { annotations?: Record<string, string> };
      spec?: { containers?: Array<{ env?: Array<{ name: string; value?: string }> }> };
    };
  };
};

/** The server's static IP, from the Multus annotation (every release) or the SERVER_IP env. */
export function serverIpFromDeployment(dep: DeploymentLike): string {
  const template = dep.spec?.template;
  try {
    const nets = JSON.parse(template?.metadata?.annotations?.['k8s.v1.cni.cncf.io/networks'] || '[]');
    const ip = Array.isArray(nets) ? String(nets[0]?.ips?.[0] || '').split('/')[0] : '';
    if (IPV4.test(ip)) return ip;
  } catch {
    // fall through to the env
  }
  const env = template?.spec?.containers?.[0]?.env?.find((e) => e.name === 'SERVER_IP')?.value || '';
  return IPV4.test(env) ? env : '';
}

/** Servers are identified by namespace and name: the suggested names repeat across namespaces. */
export function serverKey(item: { namespace: string; name: string }): string {
  return `${item.namespace}/${item.name}`;
}

export function findServer(
  inventory: DhcpServerInventoryItem[],
  key: string | null,
): DhcpServerInventoryItem | undefined {
  return key ? inventory.find((s) => serverKey(s) === key) : undefined;
}

export function listDhcpServers(
  deployments: DeploymentLike[],
  configMaps: K8sBase[],
  pods: PodLike[],
  /**
   * The Deployment or Pod list could not be read: a missing Deployment or pod
   * then says nothing, so no server is called incomplete and pod state is
   * 'Unknown' instead of 'No pods'.
   */
  unknown: { deployments?: boolean; pods?: boolean } = {},
): DhcpServerInventoryItem[] {
  const items: DhcpServerInventoryItem[] = [];
  const cmByKey = new Map<string, K8sBase>();

  for (const cm of configMaps) {
    const labels = cm.metadata.labels || {};
    if (labels['app.kubernetes.io/managed-by'] !== MANAGED_BY) continue;
    cmByKey.set(`${cm.metadata.namespace}/${cm.metadata.name}`, cm);
  }

  for (const dep of deployments) {
    const labels = dep.metadata.labels || {};
    if (labels['app.kubernetes.io/managed-by'] !== MANAGED_BY) continue;

    const nadName = labels['oct-dhcp/nad-name'] || '';
    const nadNamespace = labels['oct-dhcp/nad-namespace'] || '';
    const ns = dep.metadata.namespace || '';

    const matchingPods = pods.filter((p) => {
      const pl = p.metadata.labels || {};
      return (
        pl['app.kubernetes.io/managed-by'] === MANAGED_BY &&
        pl['app.kubernetes.io/instance'] === dep.metadata.name &&
        p.metadata.namespace === ns
      );
    });

    const podStatus =
      matchingPods.length > 0
        ? (matchingPods[0].status?.phase || 'Unknown')
        : unknown.pods ? 'Unknown' : 'No pods';

    const cmName = dep.metadata.name;
    const cm = cmByKey.get(`${ns}/${cmName}`);
    cmByKey.delete(`${ns}/${cmName}`);
    let config: DhcpServerConfig | null = null;
    if (cm?.data?.['dnsmasq.conf']) {
      config = parseDnsmasqConf(cm.data['dnsmasq.conf']);
      config.serverIp = serverIpFromDeployment(dep);
    }

    items.push({
      name: dep.metadata.name,
      namespace: ns,
      nadName,
      nadNamespace,
      config,
      podStatus,
      deploymentName: dep.metadata.name,
      configMapName: cmName,
    });
  }

  // A ConfigMap with no Deployment is what a failed create or delete leaves:
  // list it so it can be deleted (or completed by creating the same name again).
  for (const cm of Array.from(cmByKey.values())) {
    const labels = cm.metadata.labels || {};
    const conf = cm.data?.['dnsmasq.conf'];
    items.push({
      name: cm.metadata.name,
      namespace: cm.metadata.namespace || '',
      nadName: labels['oct-dhcp/nad-name'] || '',
      nadNamespace: labels['oct-dhcp/nad-namespace'] || '',
      config: conf ? parseDnsmasqConf(conf) : null,
      podStatus: unknown.deployments ? 'Unknown' : 'No Deployment',
      deploymentName: cm.metadata.name,
      configMapName: cm.metadata.name,
      incomplete: !unknown.deployments,
    });
  }

  items.sort((a, b) => a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace));
  return items;
}

/* ------------------------------------------------------------------ */
/*  Error helpers                                                      */
/* ------------------------------------------------------------------ */

export function getK8sErrorMessage(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const obj = err as {
    message?: string;
    json?: { message?: string; code?: number };
    status?: number;
  };
  return obj.json?.message || obj.message || String(err);
}

function errorCode(err: unknown): number | undefined {
  const obj = err as { code?: number; json?: { code?: number } } | null;
  return obj?.code ?? obj?.json?.code;
}

export function isNotFound(err: unknown): boolean {
  if (errorCode(err) === 404) return true;
  const m = getK8sErrorMessage(err);
  return m.includes('not found') || m.includes('404');
}

export function isConflict(err: unknown): boolean {
  return errorCode(err) === 409;
}

export function isForbidden(err: unknown): boolean {
  if (errorCode(err) === 403) return true;
  const m = getK8sErrorMessage(err).toLowerCase();
  return m.includes('forbidden') || m.includes('cannot list resource');
}

/**
 * Watches that failed, by name: `forbidden` for a 403 (the user may not list
 * that resource across the cluster), `other` with the message otherwise.
 */
export function failedWatches(errors: Record<string, unknown>): {
  forbidden: string[];
  other: Array<{ name: string; message: string }>;
} {
  const failed = Object.entries(errors).filter(([, err]) => Boolean(err));
  return {
    forbidden: failed.filter(([, err]) => isForbidden(err)).map(([name]) => name),
    other: failed
      .filter(([, err]) => !isForbidden(err))
      .map(([name, err]) => ({ name, message: getK8sErrorMessage(err) })),
  };
}

/**
 * Namespaces for the picker: the namespace list when it could be read, else
 * the namespaces of the NADs the user can see.
 */
export function pickerNamespaces(
  namespaces: NamespaceKind[] | undefined,
  nads: NetworkAttachmentDefinitionKind[],
): NamespaceKind[] {
  if (namespaces) return namespaces;
  const names = Array.from(new Set(nads.map((n) => n.metadata.namespace).filter(Boolean))).sort();
  return names.map((name) => ({ metadata: { name } }));
}

/* ------------------------------------------------------------------ */
/*  Name helpers                                                       */
/* ------------------------------------------------------------------ */

export function suggestServerName(nadName: string): string {
  const sanitized = nadName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  // 63 characters: the name is also the app.kubernetes.io/instance label value.
  return `dhcp-${sanitized || 'server'}`.slice(0, 63).replace(/-+$/, '');
}
