import { describe, expect, it } from 'vitest';

import {
  failedWatches,
  pickerNamespaces,
  buildDhcpDeployment,
  buildDhcpScc,
  dhcpSccPatch,
  dhcpSccProblems,
  findServer,
  generateDnsmasqConf,
  isConflict,
  isNotFound,
  legacyCrbServer,
  listDhcpServers,
  parseDnsmasqConf,
  serverIpFromDeployment,
  serverKey,
  suggestGateway,
  suggestPool,
  suggestServerName,
} from '../dhcp-server';

const MANAGED = { 'app.kubernetes.io/managed-by': 'oct-network-dhcp' };

const conf = (poolStart: string) =>
  generateDnsmasqConf({
    serverIp: '',
    netmask: '255.255.255.0',
    poolStart,
    poolEnd: poolStart.replace(/\.\d+$/, '.200'),
    leaseTime: '12h',
    gateway: '',
    dnsServers: [],
    reservations: [],
  });

const deployment = (name: string, namespace: string, serverIp: string) =>
  buildDhcpDeployment({
    name,
    namespace,
    nadName: 'vlan100',
    nadNamespace: namespace,
    serverIp,
    netmask: '255.255.255.0',
    configMapName: name,
  }) as never;

const configMap = (name: string, namespace: string, poolStart: string) => ({
  metadata: { name, namespace, labels: { ...MANAGED, 'oct-dhcp/nad-name': 'vlan100', 'oct-dhcp/nad-namespace': namespace } },
  data: { 'dnsmasq.conf': conf(poolStart) },
});

describe('server selection is keyed by namespace and name (M-DHCP-1)', () => {
  // Two namespaces, each with a NAD vlan100: both servers get the suggested name dhcp-vlan100.
  const inventory = listDhcpServers(
    [deployment('dhcp-vlan100', 'team-a', '192.0.2.2'), deployment('dhcp-vlan100', 'team-b', '198.51.100.2')],
    [configMap('dhcp-vlan100', 'team-a', '192.0.2.10'), configMap('dhcp-vlan100', 'team-b', '198.51.100.10')],
    [],
  );

  it('suggests the same name in both namespaces', () => {
    expect(suggestServerName('vlan100')).toBe('dhcp-vlan100');
    expect(inventory.map((s) => s.name)).toEqual(['dhcp-vlan100', 'dhcp-vlan100']);
  });

  it('selecting the second server gives the second server and its config', () => {
    const second = inventory.find((s) => s.namespace === 'team-b')!;
    const selected = findServer(inventory, serverKey(second));
    expect(selected?.namespace).toBe('team-b');
    expect(selected?.config?.poolStart).toBe('198.51.100.10');
    expect(selected?.config?.serverIp).toBe('198.51.100.2');
    expect(findServer(inventory, serverKey(inventory[0]))?.namespace).toBe('team-a');
  });

  it('a bare name selects nothing', () => {
    expect(findServer(inventory, 'dhcp-vlan100')).toBeUndefined();
    expect(findServer(inventory, null)).toBeUndefined();
  });
});

describe('listDhcpServers', () => {
  it('lists a ConfigMap without a Deployment as an incomplete server (M-DHCP-5)', () => {
    const inv = listDhcpServers(
      [deployment('dhcp-a', 'ns1', '192.0.2.2')],
      [configMap('dhcp-a', 'ns1', '192.0.2.10'), configMap('dhcp-left', 'ns1', '192.0.2.10')],
      [],
    );
    expect(inv.map((s) => [s.name, Boolean(s.incomplete)])).toEqual([
      ['dhcp-a', false],
      ['dhcp-left', true],
    ]);
    const left = inv[1];
    expect(left).toMatchObject({ namespace: 'ns1', nadName: 'vlan100', deploymentName: 'dhcp-left', configMapName: 'dhcp-left', podStatus: 'No Deployment' });
  });

  it('ignores ConfigMaps not managed by this tool', () => {
    const cm = { metadata: { name: 'other', namespace: 'ns1', labels: {} }, data: { 'dnsmasq.conf': conf('192.0.2.10') } };
    expect(listDhcpServers([], [cm], [])).toEqual([]);
  });
});

describe('serverIpFromDeployment', () => {
  it('reads the Multus annotation', () => {
    expect(serverIpFromDeployment(deployment('d', 'ns', '192.0.2.7'))).toBe('192.0.2.7');
  });
  it('falls back to the SERVER_IP env and ignores junk', () => {
    const env = { metadata: { name: 'd' }, spec: { template: { spec: { containers: [{ env: [{ name: 'SERVER_IP', value: '192.0.2.8' }] }] } } } };
    expect(serverIpFromDeployment(env)).toBe('192.0.2.8');
    const junk = { metadata: { name: 'd' }, spec: { template: { metadata: { annotations: { 'k8s.v1.cni.cncf.io/networks': 'vlan100' } } } } };
    expect(serverIpFromDeployment(junk)).toBe('');
  });
});

describe('suggestions stay valid', () => {
  it('keeps the server IP out of the suggested pool', () => {
    expect(suggestPool('192.0.2.2', '255.255.255.0')).toEqual({ start: '192.0.2.10', end: '192.0.2.254' });
    expect(suggestPool('192.0.2.100', '255.255.255.0')).toEqual({ start: '192.0.2.101', end: '192.0.2.254' });
    expect(suggestPool('192.0.2.254', '255.255.255.0')).toEqual({ start: '192.0.2.10', end: '192.0.2.253' });
  });

  it('suggests no pool when the server leaves no address for one', () => {
    // /30: hosts .1 and .2. With the server at .2 the old suggestion was .2-.2, the server itself.
    expect(suggestPool('192.0.2.2', '255.255.255.252')).toEqual({ start: '', end: '' });
    expect(suggestPool('192.0.2.1', '255.255.255.252')).toEqual({ start: '192.0.2.2', end: '192.0.2.2' });
    expect(suggestPool('192.0.2.6', '255.255.255.248')).toEqual({ start: '192.0.2.2', end: '192.0.2.5' });
    expect(suggestPool('192.0.2.0', '255.255.255.254')).toEqual({ start: '', end: '' });
    expect(suggestPool('192.0.2.1', '255.255.255.255')).toEqual({ start: '', end: '' });
  });

  it('suggests the first host of the subnet as the gateway, never the server itself', () => {
    expect(suggestGateway('192.0.2.50')).toBe('192.0.2.1');
    expect(suggestGateway('192.0.2.200', '255.255.255.128')).toBe('192.0.2.129');
    expect(suggestGateway('192.0.2.1')).toBe('');
    expect(suggestGateway('bad')).toBe('');
  });

  it('suggests names that fit a label value (63 characters)', () => {
    const name = suggestServerName('x'.repeat(70));
    expect(name.length).toBeLessThanOrEqual(63);
    expect(suggestServerName(`${'a'.repeat(57)}-b`)).toBe(`dhcp-${'a'.repeat(57)}`);
  });
});

describe('dnsmasq pods (M-DHCP-6)', () => {
  it('disables the DNS service so no open forwarder runs on the network', () => {
    const lines = conf('192.0.2.10').split('\n');
    expect(lines).toContain('port=0');
    expect(lines.some((l) => l.startsWith('dhcp-option=6'))).toBe(false);
  });

  it('writes no DNS forwarder settings, which do nothing with port=0', () => {
    const config = {
      serverIp: '192.0.2.2',
      netmask: '255.255.255.0',
      poolStart: '192.0.2.10',
      poolEnd: '192.0.2.200',
      leaseTime: '12h',
      gateway: '192.0.2.1',
      dnsServers: ['198.51.100.53', '203.0.113.53'],
      reservations: [{ mac: '02:00:00:00:00:01', ip: '192.0.2.50', hostname: 'vm1', source: 'manual' as const }],
    };
    expect(generateDnsmasqConf(config)).toBe(
      [
        'interface=net1',
        'bind-interfaces',
        'port=0',
        'dhcp-range=192.0.2.10,192.0.2.200,255.255.255.0,12h',
        'dhcp-option=3,192.0.2.1',
        'dhcp-option=6,198.51.100.53,203.0.113.53',
        'dhcp-host=02:00:00:00:00:01,192.0.2.50,vm1',
        'dhcp-leasefile=/var/lib/dnsmasq/dnsmasq.leases',
        '',
      ].join('\n'),
    );
    // The DNS servers still read back from option 6, and configs written by
    // earlier releases (server= lines only) still parse.
    expect(parseDnsmasqConf(generateDnsmasqConf(config)).dnsServers).toEqual(config.dnsServers);
    expect(parseDnsmasqConf('no-resolv\nserver=198.51.100.53\n').dnsServers).toEqual(['198.51.100.53']);
  });

  it('does not mount an API token', () => {
    const dep = deployment('d', 'ns', '192.0.2.2') as { spec: { template: { spec: Record<string, unknown> } } };
    expect(dep.spec.template.spec.automountServiceAccountToken).toBe(false);
  });
});

/** The oct-dhcp-netraw SCC as releases up to 1.0.6 created it. */
const legacyScc = {
  apiVersion: 'security.openshift.io/v1',
  kind: 'SecurityContextConstraints',
  metadata: { name: 'oct-dhcp-netraw', labels: { 'app.kubernetes.io/managed-by': 'oct-network-dhcp' } },
  allowedCapabilities: ['NET_RAW', 'NET_BIND_SERVICE', 'NET_ADMIN'],
  allowPrivilegeEscalation: true,
  allowPrivilegedContainer: false,
  allowHostDirVolumePlugin: false,
  allowHostIPC: false,
  allowHostNetwork: false,
  allowHostPID: false,
  allowHostPorts: false,
  defaultAddCapabilities: null,
  requiredDropCapabilities: ['MKNOD'],
  fsGroup: { type: 'RunAsAny' },
  runAsUser: { type: 'RunAsAny' },
  seLinuxContext: { type: 'MustRunAs' },
  supplementalGroups: { type: 'RunAsAny' },
  volumes: ['configMap', 'emptyDir', 'projected', 'secret', 'downwardAPI', 'persistentVolumeClaim'],
  users: [],
  groups: [],
  priority: null,
};

/** The dnsmasq pod template as releases 1.0.3 to 1.0.6 created it. */
const legacyPodSpec = {
  serviceAccountName: 'dhcp-dhcp-vlan100',
  containers: [
    {
      name: 'dnsmasq',
      securityContext: { runAsUser: 0, capabilities: { add: ['NET_RAW', 'NET_BIND_SERVICE', 'NET_ADMIN'] } },
    },
  ],
  volumes: [
    { name: 'dnsmasq-config', configMap: { name: 'dhcp-vlan100' } },
    { name: 'dnsmasq-leases', emptyDir: {} },
  ],
};

describe('upgrades from releases up to 1.0.6 (M-DHCP-3)', () => {
  it('patches the old SCC to the current definition and adds the extension label', () => {
    const ops = dhcpSccPatch(legacyScc);
    expect(ops.map((o) => o.path).sort()).toEqual(
      ['/allowPrivilegeEscalation', '/metadata/labels', '/runAsUser', '/seccompProfiles', '/volumes'].sort(),
    );
    expect(ops.every((o) => o.op === 'add')).toBe(true);
    expect(ops.find((o) => o.path === '/metadata/labels')?.value).toEqual({
      'app.kubernetes.io/managed-by': 'oct-network-dhcp',
      'communitytools.io/extension': 'oct-network-dhcp',
    });
    // Applying the patch gives the current SCC.
    const patched: Record<string, unknown> = { ...legacyScc };
    for (const o of ops) {
      if (o.path === '/metadata/labels') patched.metadata = { ...legacyScc.metadata, labels: o.value };
      else patched[o.path.slice(1)] = o.value;
    }
    expect(dhcpSccPatch(patched)).toEqual([]);
  });

  it('keeps labels an admin added and leaves users and groups alone', () => {
    const scc = { ...legacyScc, users: ['system:serviceaccount:x:y'], metadata: { labels: { team: 'net' } } };
    const ops = dhcpSccPatch(scc);
    expect(ops.find((o) => o.path === '/metadata/labels')?.value).toMatchObject({ team: 'net' });
    expect(ops.some((o) => o.path === '/users' || o.path === '/groups')).toBe(false);
  });

  it('finds nothing to change on a current SCC as the API returns it (any order, extra fields)', () => {
    const current = buildDhcpScc() as Record<string, unknown>;
    const fromApi = {
      ...current,
      volumes: [...(current.volumes as string[])].reverse(),
      runAsUser: { uid: 0, type: 'MustRunAs' },
      defaultAddCapabilities: undefined,
      priority: null,
      readOnlyRootFilesystem: false,
    };
    expect(dhcpSccPatch(fromApi)).toEqual([]);
  });

  it('old and current dnsmasq pod specs are admitted by the current SCC', () => {
    expect(dhcpSccProblems(legacyPodSpec)).toEqual([]);
    const current = deployment('d', 'ns', '192.0.2.2') as { spec: { template: { spec: never } } };
    expect(dhcpSccProblems(current.spec.template.spec)).toEqual([]);
  });

  it('reports pod specs the current SCC would refuse', () => {
    const c = legacyPodSpec.containers[0];
    expect(dhcpSccProblems({ ...legacyPodSpec, volumes: [{ name: 'data', persistentVolumeClaim: { claimName: 'x' } }] })).toEqual([
      'volume data (persistentVolumeClaim)',
    ]);
    expect(dhcpSccProblems({ ...legacyPodSpec, containers: [{ ...c, securityContext: { ...c.securityContext, allowPrivilegeEscalation: true } }] })).toEqual([
      'dnsmasq: allowPrivilegeEscalation',
    ]);
    expect(dhcpSccProblems({ ...legacyPodSpec, securityContext: { runAsUser: 1000 }, containers: [{ name: 'dnsmasq' }] })).toEqual([
      'dnsmasq: runAsUser 1000',
    ]);
    expect(dhcpSccProblems({ ...legacyPodSpec, hostNetwork: true, containers: [{ name: 'x', securityContext: { capabilities: { add: ['SYS_ADMIN'] } } }] })).toEqual([
      'hostNetwork',
      'x: capability SYS_ADMIN',
    ]);
  });

  it('recognises the per-server ClusterRoleBindings of earlier releases', () => {
    const crb = {
      metadata: { name: 'oct-dhcp-dhcp-vlan100-team-a', labels: MANAGED },
      roleRef: { kind: 'ClusterRole', name: 'oct-dhcp-netraw-use' },
      subjects: [{ kind: 'ServiceAccount', name: 'dhcp-dhcp-vlan100', namespace: 'team-a' }],
    };
    expect(legacyCrbServer(crb)).toEqual({ name: 'dhcp-vlan100', namespace: 'team-a' });
    expect(legacyCrbServer({ ...crb, roleRef: { kind: 'ClusterRole', name: 'system:openshift:scc:anyuid' } })).not.toBeNull();
    expect(legacyCrbServer({ ...crb, metadata: { labels: {} } })).toBeNull();
    expect(legacyCrbServer({ ...crb, roleRef: { kind: 'ClusterRole', name: 'cluster-admin' } })).toBeNull();
    expect(legacyCrbServer({ ...crb, subjects: [...crb.subjects, ...crb.subjects] })).toBeNull();
    expect(legacyCrbServer({ ...crb, subjects: [{ kind: 'User', name: 'dhcp-x', namespace: 'a' }] })).toBeNull();
  });
});

describe('error helpers', () => {
  it('recognise 404 and 409', () => {
    expect(isNotFound({ code: 404 })).toBe(true);
    expect(isNotFound({ json: { code: 404 } })).toBe(true);
    expect(isNotFound(new Error('deployments.apps "x" not found'))).toBe(true);
    expect(isNotFound({ code: 403, message: 'forbidden' })).toBe(false);
    expect(isConflict({ code: 409 })).toBe(true);
    expect(isConflict({ code: 404 })).toBe(false);
  });
});

describe('failedWatches', () => {
  it('names the lists the user may not read (403) and keeps other errors apart', () => {
    expect(
      failedWatches({
        NetworkAttachmentDefinitions: { json: { code: 403, message: 'forbidden' } },
        namespaces: { message: 'namespaces is forbidden: User "dev" cannot list resource "namespaces"' },
        Deployments: undefined,
        ConfigMaps: { json: { code: 500, message: 'etcd timeout' } },
        pods: null,
      }),
    ).toEqual({
      forbidden: ['NetworkAttachmentDefinitions', 'namespaces'],
      other: [{ name: 'ConfigMaps', message: 'etcd timeout' }],
    });
  });

  it('reports nothing when every watch loaded', () => {
    expect(failedWatches({ a: undefined, b: null })).toEqual({ forbidden: [], other: [] });
  });
});

describe('pickerNamespaces', () => {
  const nad = (namespace: string) => ({ metadata: { name: 'n', namespace } });

  it('uses the namespace list when it could be read', () => {
    const list = [{ metadata: { name: 'b' } }];
    expect(pickerNamespaces(list, [nad('a')])).toBe(list);
  });

  it('falls back to the namespaces of visible NADs', () => {
    expect(pickerNamespaces(undefined, [nad('b'), nad('a'), nad('b')]).map((n) => n.metadata.name)).toEqual(['a', 'b']);
  });
});

describe('listDhcpServers when a list could not be read', () => {
  const cms = [configMap('dhcp-vlan100', 'team-a', '192.0.2.10')];

  it('marks a ConfigMap without Deployment incomplete only when Deployments were listed', () => {
    expect(listDhcpServers([], cms, [])[0]).toMatchObject({ incomplete: true, podStatus: 'No Deployment' });
  });

  it('never calls a server incomplete (and offers it for deletion) when the Deployment list failed', () => {
    const [item] = listDhcpServers([], cms, [], { deployments: true });
    expect(item.incomplete).toBe(false);
    expect(item.podStatus).toBe('Unknown');
  });

  it('shows pod state Unknown, not "No pods", when the Pod list failed', () => {
    const deps = [deployment('dhcp-vlan100', 'team-a', '192.0.2.2')];
    expect(listDhcpServers(deps, cms, [])[0].podStatus).toBe('No pods');
    expect(listDhcpServers(deps, cms, [], { pods: true })[0].podStatus).toBe('Unknown');
  });
});
