import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A tiny in-memory API server behind the console SDK calls: objects keyed by
 * kind/namespace/name, 404 and 409 like the real one, and failures on demand.
 */
type Obj = { kind?: string; metadata: { name: string; namespace?: string; labels?: Record<string, string>; resourceVersion?: string }; [k: string]: unknown };
const store = new Map<string, Obj>();
/** A stored object, typed as the test needs it. */
const stored = <T,>(k: string) => store.get(k) as unknown as T;
const failNext = new Map<string, unknown>();
const calls: string[] = [];
let access: (attrs: { resource?: string; verb?: string; name?: string }) => boolean = () => true;

const key = (kind: string, name: string, ns?: string) => `${kind}/${ns || ''}/${name}`;
const httpError = (code: number, message: string) => Object.assign(new Error(message), { code });
const maybeFail = (op: string) => {
  if (failNext.has(op)) {
    const err = failNext.get(op);
    failNext.delete(op);
    throw err;
  }
};
const matches = (o: Obj, sel?: { matchLabels?: Record<string, string> }) =>
  Object.entries(sel?.matchLabels || {}).every(([k, v]) => o.metadata.labels?.[k] === v);

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  checkAccess: vi.fn(async (attrs: { resource?: string; verb?: string; name?: string }) => ({ status: { allowed: access(attrs) } })),
  k8sGet: vi.fn(async ({ model, name, ns }: { model: { kind: string }; name: string; ns?: string }) => {
    calls.push(`get ${model.kind} ${name}`);
    const o = store.get(key(model.kind, name, ns));
    if (!o) throw httpError(404, `${model.kind} "${name}" not found`);
    return structuredClone(o);
  }),
  k8sCreate: vi.fn(async ({ model, data, ns }: { model: { kind: string }; data: Obj; ns?: string }) => {
    calls.push(`create ${model.kind} ${data.metadata.name}`);
    maybeFail(`create ${model.kind}`);
    const k = key(model.kind, data.metadata.name, ns || data.metadata.namespace);
    if (store.has(k)) throw httpError(409, `${model.kind} "${data.metadata.name}" already exists`);
    store.set(k, structuredClone({ ...data, kind: model.kind }));
    return data;
  }),
  k8sUpdate: vi.fn(async ({ model, data, ns }: { model: { kind: string }; data: Obj; ns?: string }) => {
    calls.push(`update ${model.kind} ${data.metadata.name}`);
    store.set(key(model.kind, data.metadata.name, ns || data.metadata.namespace), structuredClone(data));
    return data;
  }),
  k8sPatch: vi.fn(async ({ model, resource, data }: { model: { kind: string }; resource: Obj; data: Array<{ path: string; value: unknown }> }) => {
    calls.push(`patch ${model.kind} ${resource.metadata.name}`);
    maybeFail(`patch ${model.kind}`);
    const k = key(model.kind, resource.metadata.name, resource.metadata.namespace);
    const o = store.get(k);
    if (!o) throw httpError(404, 'not found');
    for (const op of data) {
      if (op.path === '/metadata/labels') o.metadata.labels = op.value as Record<string, string>;
      else o[op.path.slice(1)] = op.value;
    }
    return o;
  }),
  k8sDelete: vi.fn(async ({ model, resource }: { model: { kind: string }; resource: Obj }) => {
    calls.push(`delete ${model.kind} ${resource.metadata.name}`);
    maybeFail(`delete ${model.kind}`);
    const k = key(model.kind, resource.metadata.name, resource.metadata.namespace);
    if (!store.delete(k)) throw httpError(404, `${model.kind} "${resource.metadata.name}" not found`);
  }),
  k8sListItems: vi.fn(async ({ model, queryParams }: { model: { kind: string }; queryParams?: { labelSelector?: { matchLabels?: Record<string, string> } } }) => {
    calls.push(`list ${model.kind}`);
    return Array.from(store.values()).filter((o) => o.kind === model.kind && matches(o, queryParams?.labelSelector));
  }),
}));

import { DhcpActionError, createDhcpServer, deleteDhcpServer, migrateLegacyDhcp } from '../dhcp-actions';
import { buildDhcpScc } from '../dhcp-server';

const MANAGED = { 'app.kubernetes.io/managed-by': 'oct-network-dhcp' };
const kinds = (ns?: string) =>
  Array.from(store.values())
    .filter((o) => ns === undefined || o.metadata.namespace === ns)
    .map((o) => `${o.kind}/${o.metadata.name}`)
    .sort();

const opts = {
  name: 'dhcp-vlan100',
  namespace: 'team-a',
  nadName: 'vlan100',
  nadNamespace: 'team-a',
  prefix: 24,
  config: {
    serverIp: '192.0.2.2',
    netmask: '255.255.255.0',
    poolStart: '192.0.2.10',
    poolEnd: '192.0.2.254',
    leaseTime: '12h',
    gateway: '192.0.2.1',
    dnsServers: [],
    reservations: [],
  },
};
const server = { name: 'dhcp-vlan100', namespace: 'team-a', deploymentName: 'dhcp-vlan100', configMapName: 'dhcp-vlan100' };

beforeEach(() => {
  vi.spyOn(console, 'debug').mockImplementation(() => undefined);
  store.clear();
  failNext.clear();
  calls.length = 0;
  access = () => true;
});

describe('createDhcpServer (M-DHCP-5)', () => {
  it('creates the shared and per-server objects', async () => {
    await createDhcpServer(opts);
    expect(kinds()).toEqual([
      'ClusterRole/oct-dhcp-netraw-use',
      'ConfigMap/dhcp-vlan100',
      'Deployment/dhcp-vlan100',
      'RoleBinding/dhcp-dhcp-vlan100-scc',
      'SecurityContextConstraints/oct-dhcp-netraw',
      'ServiceAccount/dhcp-dhcp-vlan100',
    ]);
  });

  it('can be retried after the Deployment create failed', async () => {
    failNext.set('create Deployment', httpError(500, 'quota exceeded'));
    await expect(createDhcpServer(opts)).rejects.toThrow('quota exceeded');
    expect(kinds('team-a')).toEqual(['ConfigMap/dhcp-vlan100', 'RoleBinding/dhcp-dhcp-vlan100-scc', 'ServiceAccount/dhcp-dhcp-vlan100']);

    const retry = { ...opts, config: { ...opts.config, poolStart: '192.0.2.100' } };
    await createDhcpServer(retry);
    expect(kinds('team-a')).toContain('Deployment/dhcp-vlan100');
    // The leftover ConfigMap got the retry's settings.
    const cm = stored<{ data: Record<string, string> }>('ConfigMap/team-a/dhcp-vlan100');
    expect(cm.data['dnsmasq.conf']).toContain('dhcp-range=192.0.2.100,');
  });

  it('creates the ConfigMap before the ServiceAccount, so a failure leaves a visible server', async () => {
    failNext.set('create ServiceAccount', httpError(403, 'forbidden'));
    await expect(createDhcpServer(opts)).rejects.toThrow('forbidden');
    expect(kinds('team-a')).toEqual(['ConfigMap/dhcp-vlan100']);
  });

  it('never touches an existing server with the same name', async () => {
    await createDhcpServer(opts);
    calls.length = 0;
    const err = await createDhcpServer({ ...opts, config: { ...opts.config, poolStart: '192.0.2.100' } }).catch((e) => e);
    expect(err).toBeInstanceOf(DhcpActionError);
    expect(err.msg.values).toEqual({ name: 'dhcp-vlan100', namespace: 'team-a' });
    expect(calls).toEqual(['get Deployment dhcp-vlan100']);
  });

  it('refuses to take over a ConfigMap it did not create', async () => {
    store.set('ConfigMap/team-a/dhcp-vlan100', { kind: 'ConfigMap', metadata: { name: 'dhcp-vlan100', namespace: 'team-a' }, data: { x: '1' } });
    const err = await createDhcpServer(opts).catch((e) => e);
    expect(err).toBeInstanceOf(DhcpActionError);
    expect(err.msg.key).toMatch(/not created by this tool/);
    expect(stored<{ data: unknown }>('ConfigMap/team-a/dhcp-vlan100').data).toEqual({ x: '1' });
    expect(kinds('team-a')).not.toContain('Deployment/dhcp-vlan100');
  });

  it('updates an outdated SCC on the conflict path, best effort', async () => {
    store.set('SecurityContextConstraints//oct-dhcp-netraw', { kind: 'SecurityContextConstraints', ...(buildDhcpScc() as Obj), allowPrivilegeEscalation: true });
    await createDhcpServer(opts);
    expect(store.get('SecurityContextConstraints//oct-dhcp-netraw')?.allowPrivilegeEscalation).toBe(false);

    store.clear();
    store.set('SecurityContextConstraints//oct-dhcp-netraw', { kind: 'SecurityContextConstraints', ...(buildDhcpScc() as Obj), allowPrivilegeEscalation: true });
    failNext.set('patch SecurityContextConstraints', httpError(403, 'denied by admission policy'));
    await createDhcpServer(opts);
    expect(kinds('team-a')).toContain('Deployment/dhcp-vlan100');
  });
});

describe('deleteDhcpServer (M-DHCP-5)', () => {
  it('removes everything, ConfigMap last, then the shared SCC with the last server', async () => {
    await createDhcpServer(opts);
    calls.length = 0;
    await deleteDhcpServer(server);
    const deletes = calls.filter((c) => c.startsWith('delete'));
    expect(deletes.indexOf('delete ConfigMap dhcp-vlan100')).toBe(deletes.length - 3);
    expect(kinds()).toEqual([]);
  });

  it('can be run again after stopping halfway (the Deployment is already gone)', async () => {
    await createDhcpServer(opts);
    failNext.set('delete ServiceAccount', httpError(500, 'etcd timeout'));
    await expect(deleteDhcpServer(server)).rejects.toThrow('etcd timeout');
    // Still listed as incomplete: the ConfigMap is there.
    expect(kinds('team-a')).toEqual(['ConfigMap/dhcp-vlan100', 'ServiceAccount/dhcp-dhcp-vlan100']);

    await deleteDhcpServer(server);
    expect(kinds()).toEqual([]);
  });

  it('keeps the shared SCC while another server exists', async () => {
    await createDhcpServer(opts);
    await createDhcpServer({ ...opts, namespace: 'team-b', nadNamespace: 'team-b' });
    await deleteDhcpServer(server);
    expect(kinds()).toContain('SecurityContextConstraints/oct-dhcp-netraw');
    expect(kinds('team-b')).toContain('Deployment/dhcp-vlan100');
  });
});

/** Objects as releases up to 1.0.6 left them: broad SCC, per-server ClusterRoleBinding, no RoleBinding. */
function seedLegacy() {
  store.set('SecurityContextConstraints//oct-dhcp-netraw', {
    ...(buildDhcpScc() as Obj),
    kind: 'SecurityContextConstraints',
    metadata: { name: 'oct-dhcp-netraw', labels: MANAGED },
    allowPrivilegeEscalation: true,
    runAsUser: { type: 'RunAsAny' },
    seccompProfiles: undefined,
    volumes: ['configMap', 'emptyDir', 'projected', 'secret', 'downwardAPI', 'persistentVolumeClaim'],
  });
  store.set('Deployment/team-a/dhcp-vlan100', {
    kind: 'Deployment',
    metadata: { name: 'dhcp-vlan100', namespace: 'team-a', labels: MANAGED },
    spec: {
      template: {
        spec: {
          serviceAccountName: 'dhcp-dhcp-vlan100',
          containers: [{ name: 'dnsmasq', securityContext: { runAsUser: 0, capabilities: { add: ['NET_RAW', 'NET_BIND_SERVICE', 'NET_ADMIN'] } } }],
          volumes: [{ name: 'dnsmasq-config', configMap: { name: 'dhcp-vlan100' } }, { name: 'dnsmasq-leases', emptyDir: {} }],
        },
      },
    },
  });
  const crb = (server: string, ns: string) => ({
    kind: 'ClusterRoleBinding',
    metadata: { name: `oct-dhcp-${server}-${ns}`, labels: MANAGED },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'oct-dhcp-netraw-use' },
    subjects: [{ kind: 'ServiceAccount', name: `dhcp-${server}`, namespace: ns }],
  });
  store.set('ClusterRoleBinding//oct-dhcp-dhcp-vlan100-team-a', crb('dhcp-vlan100', 'team-a'));
  // Left by a failed create: no Deployment.
  store.set('ClusterRoleBinding//oct-dhcp-dhcp-gone-team-c', crb('dhcp-gone', 'team-c'));
}

describe('migrateLegacyDhcp (M-DHCP-3)', () => {
  it('narrows the SCC and replaces per-server ClusterRoleBindings with RoleBindings', async () => {
    seedLegacy();
    const result = await migrateLegacyDhcp();
    expect(result).toEqual({ sccUpdated: true, sccBlockedBy: [], bindingsReplaced: 2 });

    const scc = store.get('SecurityContextConstraints//oct-dhcp-netraw')!;
    expect(scc.allowPrivilegeEscalation).toBe(false);
    expect(scc.runAsUser).toEqual({ type: 'MustRunAs', uid: 0 });
    expect(scc.volumes).not.toContain('persistentVolumeClaim');
    expect(scc.metadata.labels?.['communitytools.io/extension']).toBe('oct-network-dhcp');

    expect(kinds().filter((k) => k.startsWith('ClusterRoleBinding'))).toEqual([]);
    const rb = stored<{ subjects: unknown[] }>('RoleBinding/team-a/dhcp-dhcp-vlan100-scc');
    expect(rb.subjects).toEqual([{ kind: 'ServiceAccount', name: 'dhcp-dhcp-vlan100', namespace: 'team-a' }]);
    // No RoleBinding for the binding whose server is gone; the running server is not restarted.
    expect(kinds('team-c')).toEqual([]);
    expect(calls.some((c) => c.startsWith('patch Deployment') || c.startsWith('update Deployment'))).toBe(false);
  });

  it('does nothing the second time', async () => {
    seedLegacy();
    await migrateLegacyDhcp();
    calls.length = 0;
    expect(await migrateLegacyDhcp()).toEqual({ sccUpdated: false, sccBlockedBy: [], bindingsReplaced: 0 });
    expect(calls.some((c) => /^(patch|create|delete)/.test(c))).toBe(false);
  });

  it('changes nothing for users without the rights', async () => {
    seedLegacy();
    access = () => false;
    expect(await migrateLegacyDhcp()).toEqual({ sccUpdated: false, sccBlockedBy: [], bindingsReplaced: 0 });
    expect(calls).toEqual([]);
    access = ({ resource }) => resource !== 'clusterrolebindings';
    expect((await migrateLegacyDhcp()).bindingsReplaced).toBe(0);
    expect(kinds()).toContain('ClusterRoleBinding/oct-dhcp-dhcp-vlan100-team-a');
  });

  it('skips the binding step, without an error, for an RBAC admin who may not bind the ClusterRole', async () => {
    seedLegacy();
    // May manage bindings, but has neither `bind` on the ClusterRole nor `use` on the SCC.
    access = ({ verb }) => verb !== 'bind' && verb !== 'use';
    const result = await migrateLegacyDhcp();
    expect(result.bindingsReplaced).toBe(0);
    expect(result.error).toBeUndefined();
    expect(calls.some((c) => c.startsWith('create RoleBinding') || c.startsWith('delete ClusterRoleBinding'))).toBe(false);
    expect(kinds()).toContain('ClusterRoleBinding/oct-dhcp-dhcp-vlan100-team-a');
  });

  it('replaces the bindings with `bind` on the ClusterRole, or with `use` on the SCC', async () => {
    seedLegacy();
    access = ({ verb, name }) => verb !== 'use' && (verb !== 'bind' || name === 'oct-dhcp-netraw-use');
    expect((await migrateLegacyDhcp()).bindingsReplaced).toBe(2);

    store.clear();
    seedLegacy();
    access = ({ verb, name }) => verb !== 'bind' && (verb !== 'use' || name === 'oct-dhcp-netraw');
    expect((await migrateLegacyDhcp()).bindingsReplaced).toBe(2);
  });

  it('leaves the SCC alone when a server would no longer be admitted', async () => {
    seedLegacy();
    const dep = stored<{ spec: { template: { spec: { volumes: unknown[] } } } }>('Deployment/team-a/dhcp-vlan100');
    dep.spec.template.spec.volumes.push({ name: 'data', persistentVolumeClaim: { claimName: 'x' } });
    const result = await migrateLegacyDhcp();
    expect(result.sccUpdated).toBe(false);
    expect(result.sccBlockedBy).toEqual([{ name: 'team-a/dhcp-vlan100', problems: ['volume data (persistentVolumeClaim)'] }]);
    expect(store.get('SecurityContextConstraints//oct-dhcp-netraw')?.allowPrivilegeEscalation).toBe(true);
  });

  it('reports a failed step and keeps the ClusterRoleBinding when the RoleBinding cannot be created', async () => {
    seedLegacy();
    failNext.set('patch SecurityContextConstraints', httpError(403, 'denied by admission policy'));
    failNext.set('create RoleBinding', httpError(403, 'cannot bind'));
    const result = await migrateLegacyDhcp();
    expect(result.sccUpdated).toBe(false);
    expect(result.error).toBe('cannot bind');
    expect(kinds()).toContain('ClusterRoleBinding/oct-dhcp-dhcp-vlan100-team-a');
  });
});
