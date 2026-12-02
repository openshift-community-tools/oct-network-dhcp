/**
 * Kubernetes calls for creating and deleting DHCP servers, and for bringing
 * objects left by earlier releases up to date. Both create and delete can be
 * retried after a partial failure.
 */
import {
  K8sModel,
  K8sResourceCommon,
  K8sVerb,
  checkAccess,
  k8sCreate,
  k8sDelete,
  k8sGet,
  k8sListItems,
  k8sPatch,
  k8sUpdate,
} from '@openshift-console/dynamic-plugin-sdk';

import {
  ClusterRoleBindingModel,
  ClusterRoleModel,
  ConfigMapModel,
  DeploymentModel,
  RoleBindingModel,
  SecurityContextConstraintsModel,
  ServiceAccountModel,
} from './k8s-resources';
import {
  DHCP_SCC,
  DHCP_SCC_CLUSTERROLE,
  DhcpServerConfig,
  buildDhcpConfigMap,
  buildDhcpDeployment,
  buildDhcpScc,
  buildDhcpSccClusterRole,
  buildDhcpSccRoleBinding,
  buildDhcpServiceAccount,
  cidrToNetmask,
  dhcpClusterRoleBindingName,
  dhcpRoleBindingName,
  dhcpSccPatch,
  dhcpSccProblems,
  dhcpServiceAccountName,
  getK8sErrorMessage,
  isConflict,
  isNotFound,
  legacyCrbServer,
} from './dhcp-server';
import { Msg } from './validation';
import dashboardLogger from './logger';

const LOG_ACTION = 'NETWORK_DHCP';
const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
const MANAGED_BY = 'oct-network-dhcp';
const MANAGED = { labelSelector: { matchLabels: { [MANAGED_BY_LABEL]: MANAGED_BY } } };

/** An error the tabs show translated: t(err.msg.key, err.msg.values). */
export class DhcpActionError extends Error {
  msg: Msg;
  constructor(msg: Msg) {
    super(msg.key);
    this.msg = msg;
    // Keeps instanceof working when TypeScript compiles classes to ES5.
    Object.setPrototypeOf(this, DhcpActionError.prototype);
  }
}

type Obj = K8sResourceCommon & Record<string, unknown>;
const asK8s = (o: Record<string, unknown>) => o as unknown as K8sResourceCommon;

async function createIgnoringConflict(model: K8sModel, data: Record<string, unknown>, ns?: string) {
  try {
    await k8sCreate({ model, data: asK8s(data), ...(ns ? { ns } : {}) });
  } catch (e) {
    if (!isConflict(e)) throw e;
  }
}

async function deleteIgnoringMissing(model: K8sModel, name: string, ns?: string) {
  try {
    await k8sDelete({
      model,
      resource: { metadata: { name, ...(ns ? { namespace: ns } : {}) } } as K8sResourceCommon,
    });
  } catch (e) {
    if (!isNotFound(e)) throw e;
    dashboardLogger.info(LOG_ACTION, `${model.kind} already absent`, ns ? `${ns}/${name}` : name);
  }
}

type PodSpec = Parameters<typeof dhcpSccProblems>[0];

const listManagedDeployments = () => k8sListItems<Obj>({ model: DeploymentModel, queryParams: MANAGED });

/**
 * Bring an existing oct-dhcp-netraw SCC to the current definition, but only when
 * every DHCP server Deployment would still be admitted by it. Returns the servers
 * that would not be (the SCC is then left as it is).
 */
export async function updateDhcpSccIfOutdated(): Promise<{ updated: boolean; blocked: Array<{ name: string; problems: string[] }> }> {
  let scc: Obj;
  try {
    scc = await k8sGet<Obj>({ model: SecurityContextConstraintsModel, name: DHCP_SCC });
  } catch (e) {
    if (isNotFound(e)) return { updated: false, blocked: [] };
    throw e;
  }
  const ops = dhcpSccPatch(scc);
  if (ops.length === 0) return { updated: false, blocked: [] };

  const deployments = await listManagedDeployments();
  const blocked = deployments
    .map((d) => ({
      name: `${d.metadata?.namespace}/${d.metadata?.name}`,
      problems: dhcpSccProblems((d as { spec?: { template?: { spec?: PodSpec } } }).spec?.template?.spec),
    }))
    .filter((b) => b.problems.length > 0);
  if (blocked.length > 0) {
    dashboardLogger.warn(LOG_ACTION, 'SCC left as it is: some servers would not be admitted by the current one', JSON.stringify(blocked));
    return { updated: false, blocked };
  }
  dashboardLogger.info(LOG_ACTION, 'Updating SCC to the current definition', DHCP_SCC);
  await k8sPatch({ model: SecurityContextConstraintsModel, resource: { metadata: { name: DHCP_SCC } } as K8sResourceCommon, data: ops });
  return { updated: true, blocked: [] };
}

export type CreateDhcpServerOptions = {
  name: string;
  namespace: string;
  nadName: string;
  nadNamespace: string;
  config: DhcpServerConfig;
  prefix: number;
};

/**
 * Create a DHCP server. Safe to run again after a failure: shared and per-server
 * objects that already exist are kept, and a ConfigMap left by an earlier attempt
 * (labelled by this tool, with no Deployment) is updated. An existing server with
 * the same name is never touched.
 */
export async function createDhcpServer(o: CreateDhcpServerOptions): Promise<void> {
  const { name, namespace: ns } = o;

  let exists = true;
  try {
    await k8sGet({ model: DeploymentModel, name, ns });
  } catch (e) {
    if (!isNotFound(e)) throw e;
    exists = false;
  }
  if (exists) {
    throw new DhcpActionError({ key: 'A DHCP server named {{name}} already exists in {{namespace}}.', values: { name, namespace: ns } });
  }

  dashboardLogger.info(LOG_ACTION, 'Ensuring SCC', DHCP_SCC);
  try {
    await k8sCreate({ model: SecurityContextConstraintsModel, data: asK8s(buildDhcpScc()) });
  } catch (e) {
    if (!isConflict(e)) throw e;
    // An SCC left by an earlier release. Best effort: the page also does this on load.
    await updateDhcpSccIfOutdated().catch((err) =>
      dashboardLogger.warn(LOG_ACTION, 'Could not update the existing SCC', getK8sErrorMessage(err)),
    );
  }
  dashboardLogger.info(LOG_ACTION, 'Ensuring ClusterRole', DHCP_SCC_CLUSTERROLE);
  await createIgnoringConflict(ClusterRoleModel, buildDhcpSccClusterRole());

  // The ConfigMap first: if a later step fails, the server shows up in the Manage
  // tab as incomplete, where it can be deleted.
  dashboardLogger.info(LOG_ACTION, 'Creating ConfigMap', `${ns}/${name}`);
  const cm = buildDhcpConfigMap({ name, namespace: ns, nadName: o.nadName, nadNamespace: o.nadNamespace, config: o.config });
  try {
    await k8sCreate({ model: ConfigMapModel, data: asK8s(cm), ns });
  } catch (e) {
    if (!isConflict(e)) throw e;
    const existing = await k8sGet<Obj>({ model: ConfigMapModel, name, ns });
    if (existing.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) {
      throw new DhcpActionError({ key: 'A ConfigMap named {{name}} already exists in {{namespace}} and was not created by this tool. Choose another name.', values: { name, namespace: ns } });
    }
    dashboardLogger.info(LOG_ACTION, 'Reusing the ConfigMap left by an earlier attempt', `${ns}/${name}`);
    await k8sUpdate({
      model: ConfigMapModel,
      data: asK8s({ ...existing, metadata: { ...existing.metadata, labels: (cm.metadata as { labels: object }).labels }, data: cm.data }),
      ns,
    });
  }

  // The per-server ServiceAccount and RoleBinding are identical for a given name:
  // keep one left over from an earlier attempt or server.
  dashboardLogger.info(LOG_ACTION, 'Ensuring ServiceAccount and RoleBinding', `${ns}/${dhcpServiceAccountName(name)}`);
  await createIgnoringConflict(ServiceAccountModel, buildDhcpServiceAccount({ name, namespace: ns }), ns);
  await createIgnoringConflict(RoleBindingModel, buildDhcpSccRoleBinding({ name, namespace: ns }), ns);

  dashboardLogger.info(LOG_ACTION, 'Creating Deployment', `${ns}/${name}`);
  const dep = buildDhcpDeployment({
    name,
    namespace: ns,
    nadName: o.nadName,
    nadNamespace: o.nadNamespace,
    serverIp: o.config.serverIp,
    netmask: cidrToNetmask(o.prefix),
    configMapName: name,
  });
  await k8sCreate({ model: DeploymentModel, data: asK8s(dep), ns });
}

/**
 * Delete a DHCP server. Objects that are already gone are skipped, so a delete
 * that stopped halfway can be run again. The ConfigMap goes last: until it is
 * gone the server stays listed (as incomplete) in the Manage tab.
 */
export async function deleteDhcpServer(item: { name: string; namespace: string; deploymentName: string; configMapName: string }): Promise<void> {
  const ns = item.namespace;
  dashboardLogger.info(LOG_ACTION, 'Deleting DHCP server', `${ns}/${item.name}`);
  await deleteIgnoringMissing(DeploymentModel, item.deploymentName, ns);
  await deleteIgnoringMissing(RoleBindingModel, dhcpRoleBindingName(item.name), ns);
  // Releases up to 1.0.6 used a ClusterRoleBinding per server.
  await deleteIgnoringMissing(ClusterRoleBindingModel, dhcpClusterRoleBindingName(item.name, ns));
  await deleteIgnoringMissing(ServiceAccountModel, dhcpServiceAccountName(item.name), ns);
  await deleteIgnoringMissing(ConfigMapModel, item.configMapName, ns);

  // The last DHCP server is gone: remove the SCC and the ClusterRole that grants
  // its use, so no privileged-capability SCC stays on the cluster. Best effort: the
  // server itself is already deleted, so a user who may not list Deployments in
  // every namespace (or delete the SCC) gets a logged warning, not a failed delete.
  try {
    const remaining = await listManagedDeployments();
    if (remaining.length === 0) {
      dashboardLogger.info(LOG_ACTION, 'Last DHCP server deleted: removing SCC and ClusterRole', DHCP_SCC);
      await deleteIgnoringMissing(ClusterRoleModel, DHCP_SCC_CLUSTERROLE);
      await deleteIgnoringMissing(SecurityContextConstraintsModel, DHCP_SCC);
    }
  } catch (e) {
    dashboardLogger.warn(LOG_ACTION, 'Server deleted; could not check for other DHCP servers or remove the shared SCC (a cluster admin can delete it when no server uses it)', getK8sErrorMessage(e));
  }
}

const allowed = async (attrs: Parameters<typeof checkAccess>[0]) =>
  Boolean((await checkAccess(attrs))?.status?.allowed);

export type MigrationResult = {
  sccUpdated: boolean;
  /** Servers that keep the old SCC from being narrowed, with the reasons. */
  sccBlockedBy: Array<{ name: string; problems: string[] }>;
  /** Per-server ClusterRoleBindings removed (replaced by a RoleBinding when the server still exists). */
  bindingsReplaced: number;
  /** Set when a step failed (for example, denied by an admission policy). */
  error?: string;
};

/**
 * Runs when the page loads, for users allowed to make the change: brings objects
 * from releases up to 1.0.6 to the current design. The SCC gets the current,
 * narrower definition and the extension label; per-server ClusterRoleBindings are
 * replaced by RoleBindings in the server's namespace. Running DHCP pods are not
 * restarted (their specs are admitted by the current SCC).
 */
export async function migrateLegacyDhcp(): Promise<MigrationResult> {
  const result: MigrationResult = { sccUpdated: false, sccBlockedBy: [], bindingsReplaced: 0 };

  const canPatchScc = await allowed({ group: 'security.openshift.io', resource: 'securitycontextconstraints', verb: 'patch', name: DHCP_SCC });
  const canListDeployments = await allowed({ group: 'apps', resource: 'deployments', verb: 'list' });
  if (canPatchScc && canListDeployments) {
    try {
      const scc = await updateDhcpSccIfOutdated();
      result.sccUpdated = scc.updated;
      result.sccBlockedBy = scc.blocked;
    } catch (e) {
      result.error = getK8sErrorMessage(e);
      dashboardLogger.warn(LOG_ACTION, 'Could not update the SCC', result.error);
    }
  }

  const rbac = 'rbac.authorization.k8s.io';
  // A RoleBinding to the ClusterRole is only admitted with `bind` on it, or when
  // the user already holds what it grants (`use` on the SCC). Without either, the
  // create would fail on every page load. (The SDK's verb type lists neither verb;
  // the access review takes any.)
  const canReplaceBindings =
    canListDeployments &&
    (await allowed({ group: rbac, resource: 'clusterrolebindings', verb: 'list' })) &&
    (await allowed({ group: rbac, resource: 'clusterrolebindings', verb: 'delete' })) &&
    (await allowed({ group: rbac, resource: 'rolebindings', verb: 'create' })) &&
    ((await allowed({ group: rbac, resource: 'clusterroles', verb: 'bind' as K8sVerb, name: DHCP_SCC_CLUSTERROLE })) ||
      (await allowed({ group: 'security.openshift.io', resource: 'securitycontextconstraints', verb: 'use' as K8sVerb, name: DHCP_SCC })));
  if (!canReplaceBindings) return result;

  const crbs = await k8sListItems<Obj>({ model: ClusterRoleBindingModel, queryParams: MANAGED });
  const legacy = crbs
    .map((crb) => ({ crb, server: legacyCrbServer(crb as Parameters<typeof legacyCrbServer>[0]) }))
    .filter((l) => l.server);
  if (legacy.length === 0) return result;

  const servers = new Set((await listManagedDeployments()).map((d) => `${d.metadata?.namespace}/${d.metadata?.name}`));
  for (const { crb, server } of legacy) {
    if (!server) continue;
    const crbName = crb.metadata?.name || '';
    try {
      // A binding whose server is gone (a failed create) is only removed.
      const running = servers.has(`${server.namespace}/${server.name}`);
      if (running) {
        await createIgnoringConflict(RoleBindingModel, buildDhcpSccRoleBinding(server), server.namespace);
      }
      await deleteIgnoringMissing(ClusterRoleBindingModel, crbName);
      result.bindingsReplaced++;
      dashboardLogger.info(
        LOG_ACTION,
        running ? 'Replaced ClusterRoleBinding with a RoleBinding' : 'Removed ClusterRoleBinding of a server that no longer exists',
        running ? `${crbName} -> ${server.namespace}/${dhcpRoleBindingName(server.name)}` : crbName,
      );
    } catch (e) {
      result.error = getK8sErrorMessage(e);
      dashboardLogger.warn(LOG_ACTION, `Could not replace ClusterRoleBinding ${crbName}`, result.error);
    }
  }
  return result;
}
