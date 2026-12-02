import {
  K8sResourceCommon,
  DocumentTitle,
  ListPageHeader,
  useK8sWatchResource,
} from '@openshift-console/dynamic-plugin-sdk';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom-v5-compat';
import {
  Alert,
  AlertActionCloseButton,
  Breadcrumb,
  BreadcrumbItem,
  Bullseye,
  PageSection,
  Spinner,
  Stack,
  StackItem,
  Tab,
  Tabs,
  TabTitleText,
} from '@patternfly/react-core';
import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';

import {
  NetworkAttachmentDefinitionModel,
  NamespaceModel,
  DeploymentModel,
  ConfigMapModel,
  VirtualMachineInstanceModel,
  PodModel,
} from '../utils/k8s-resources';
import {
  NetworkAttachmentDefinitionKind,
  NamespaceKind,
  VirtualMachineInstanceKind,
  failedWatches,
  listDhcpServers,
  pickerNamespaces,
} from '../utils/dhcp-server';
import { MigrationResult, migrateLegacyDhcp } from '../utils/dhcp-actions';
import CommunityDisclaimer from './CommunityDisclaimer';
import CreateDhcpTab from './CreateDhcpTab';
import ManageDhcpTab from './ManageDhcpTab';

import './network-dhcp.css';

const MANAGED_BY_SELECTOR = 'app.kubernetes.io/managed-by=oct-network-dhcp';

const NetworkDhcpPage: FC = () => {
  const { t } = useTranslation('plugin__oct-network-dhcp');
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState<string | number>(0);
  const [migration, setMigration] = useState<MigrationResult | null>(null);

  /* ---- Objects from earlier releases: updated once per page load, if allowed ---- */
  useEffect(() => {
    let active = true;
    migrateLegacyDhcp()
      .then((r) => active && setMigration(r))
      .catch((e) => active && setMigration({ sccUpdated: false, sccBlockedBy: [], bindingsReplaced: 0, error: String(e?.message || e) }));
    return () => {
      active = false;
    };
  }, []);

  /* ---- K8s watches ---- */
  const [nadList, nadsLoaded, nadError] = useK8sWatchResource<K8sResourceCommon[]>({
    groupVersionKind: {
      group: NetworkAttachmentDefinitionModel.apiGroup,
      version: NetworkAttachmentDefinitionModel.apiVersion,
      kind: NetworkAttachmentDefinitionModel.kind,
    },
    isList: true,
    namespaced: true,
  });

  const [nsList, nsLoaded, nsError] = useK8sWatchResource<K8sResourceCommon[]>({
    groupVersionKind: {
      group: '',
      version: NamespaceModel.apiVersion,
      kind: NamespaceModel.kind,
    },
    isList: true,
    namespaced: false,
  });

  const [depList, depsLoaded, depError] = useK8sWatchResource<K8sResourceCommon[]>({
    groupVersionKind: {
      group: DeploymentModel.apiGroup,
      version: DeploymentModel.apiVersion,
      kind: DeploymentModel.kind,
    },
    isList: true,
    namespaced: true,
    selector: { matchLabels: { 'app.kubernetes.io/managed-by': 'oct-network-dhcp' } },
  });

  const [cmList, cmsLoaded, cmError] = useK8sWatchResource<K8sResourceCommon[]>({
    groupVersionKind: {
      group: '',
      version: ConfigMapModel.apiVersion,
      kind: ConfigMapModel.kind,
    },
    isList: true,
    namespaced: true,
    selector: { matchLabels: { 'app.kubernetes.io/managed-by': 'oct-network-dhcp' } },
  });

  const [vmiList, vmisLoaded] = useK8sWatchResource<K8sResourceCommon[]>({
    groupVersionKind: {
      group: VirtualMachineInstanceModel.apiGroup,
      version: VirtualMachineInstanceModel.apiVersion,
      kind: VirtualMachineInstanceModel.kind,
    },
    isList: true,
    namespaced: true,
    optional: true,
  });

  const [podList, podsLoaded, podError] = useK8sWatchResource<K8sResourceCommon[]>({
    groupVersionKind: {
      group: '',
      version: PodModel.apiVersion,
      kind: PodModel.kind,
    },
    isList: true,
    namespaced: true,
    selector: { matchLabels: { 'app.kubernetes.io/managed-by': 'oct-network-dhcp' } },
  });

  /* ---- Derived data ---- */
  const nads = useMemo(
    () => (nadList as unknown as NetworkAttachmentDefinitionKind[]) || [],
    [nadList],
  );
  // Without the namespace list, offer the namespaces of the NADs the user can see.
  const namespaces = useMemo(
    () => pickerNamespaces(nsError ? undefined : (nsList as unknown as NamespaceKind[]) || [], nads),
    [nsList, nsError, nads],
  );
  const vmis = useMemo(
    () => (vmiList as unknown as VirtualMachineInstanceKind[]) || [],
    [vmiList],
  );
  const inventory = useMemo(
    () =>
      listDhcpServers(
        (depList || []) as unknown as Parameters<typeof listDhcpServers>[0],
        (cmList || []) as unknown as Array<{
          metadata: { name: string; namespace?: string; labels?: Record<string, string> };
          data?: Record<string, string>;
        }>,
        (podList || []) as unknown as Array<{
          metadata: { name: string; namespace?: string; labels?: Record<string, string> };
          status?: { phase?: string };
        }>,
        { deployments: Boolean(depError), pods: Boolean(podError) },
      ),
    [depList, cmList, podList, depError, podError],
  );

  /* ---- Navigation ---- */
  const goNetworkHub = useCallback(() => {
    navigate('/community-tools/network');
  }, [navigate]);

  /* ---- Loading ---- */
  // A failed watch counts as loaded: a user without cluster-wide list rights
  // gets a 403 and sees which permission is missing instead of a spinner.
  const ready =
    (nadsLoaded || Boolean(nadError)) &&
    (nsLoaded || Boolean(nsError)) &&
    (depsLoaded || Boolean(depError)) &&
    (cmsLoaded || Boolean(cmError)) &&
    (podsLoaded || Boolean(podError));
  const failed = failedWatches({
    NetworkAttachmentDefinitions: nadError,
    namespaces: nsError,
    Deployments: depError,
    ConfigMaps: cmError,
    pods: podError,
  });

  if (!ready) {
    return (
      <PageSection>
        <Bullseye>
          <Spinner size="xl" />
        </Bullseye>
      </PageSection>
    );
  }

  // suppress unused variable warning
  void MANAGED_BY_SELECTOR;
  void vmisLoaded;

  return (
    <>
      <DocumentTitle>{t('Network DHCP')}</DocumentTitle>

      <PageSection type="breadcrumb">
        <Breadcrumb>
          <BreadcrumbItem
            component="a"
            onClick={(e) => {
              e.preventDefault();
              goNetworkHub();
            }}
          >
            {t('Network')}
          </BreadcrumbItem>
          <BreadcrumbItem isActive>{t('Network DHCP')}</BreadcrumbItem>
        </Breadcrumb>
      </PageSection>

      <ListPageHeader title={t('Network DHCP')} />

      <PageSection>
        <Stack hasGutter>
          <StackItem>
            <CommunityDisclaimer />
          </StackItem>

          <StackItem>
            <p className="netdhcp-lead">
              {t('Create and manage dnsmasq DHCP servers on NAD VLAN networks. Each server runs as a pod with a static IP on the target network, providing DHCP to connected clients.')}
            </p>
          </StackItem>

          {failed.forbidden.length > 0 && (
            <StackItem>
              <Alert
                variant="warning"
                isInline
                title={t('You need permission to list {{resources}} across the cluster to see everything on this page.', {
                  resources: failed.forbidden.join(', '),
                })}
              >
                {t('What these lists would show is missing or incomplete below: NADs and namespaces to pick from, and the DHCP servers with their status.')}
              </Alert>
            </StackItem>
          )}
          {failed.other.map((f) => (
            <StackItem key={f.name}>
              <Alert variant="warning" isInline title={t('Could not list {{resource}}', { resource: f.name })}>
                {f.message}
              </Alert>
            </StackItem>
          ))}

          {migration && (migration.sccUpdated || migration.bindingsReplaced > 0) && (
            <StackItem>
              <Alert
                variant="info"
                isInline
                title={t('Updated DHCP objects from an earlier release')}
                actionClose={<AlertActionCloseButton onClose={() => setMigration(null)} />}
              >
                {migration.sccUpdated && <p>{t('The oct-dhcp-netraw SCC now has the current, narrower definition.')}</p>}
                {migration.bindingsReplaced > 0 && (
                  <p>
                    {t('Removed {{count}} per-server ClusterRoleBindings; each running server now uses a RoleBinding in its own namespace.', {
                      count: migration.bindingsReplaced,
                    })}
                  </p>
                )}
              </Alert>
            </StackItem>
          )}
          {migration && (migration.sccBlockedBy.length > 0 || migration.error) && (
            <StackItem>
              <Alert variant="warning" isInline title={t('Could not finish updating DHCP objects from an earlier release')}>
                {migration.sccBlockedBy.length > 0 && (
                  <p>
                    {t('The oct-dhcp-netraw SCC was left as it is, because the current one would not admit these servers: {{servers}}', {
                      servers: migration.sccBlockedBy.map((b) => `${b.name} (${b.problems.join(', ')})`).join('; '),
                    })}
                  </p>
                )}
                {migration.error && <p>{migration.error}</p>}
              </Alert>
            </StackItem>
          )}

          <StackItem>
            <Tabs
              activeKey={activeTab}
              onSelect={(_e, key) => setActiveTab(key)}
              aria-label={t('DHCP tabs')}
            >
              <Tab
                eventKey={0}
                title={<TabTitleText>{t('Create DHCP Server')}</TabTitleText>}
              >
                <div style={{ paddingTop: 'var(--pf-t--global--spacer--md, 16px)' }}>
                  <CreateDhcpTab nads={nads} namespaces={namespaces} inventory={inventory} />
                </div>
              </Tab>
              <Tab
                eventKey={1}
                title={<TabTitleText>{t('Manage DHCP Servers')}</TabTitleText>}
              >
                <div style={{ paddingTop: 'var(--pf-t--global--spacer--md, 16px)' }}>
                  <ManageDhcpTab
                    inventory={inventory}
                    vmis={vmis}
                    rawConfigMaps={(cmList || []) as K8sResourceCommon[]}
                    depError={depError}
                    cmError={cmError}
                    podError={podError}
                  />
                </div>
              </Tab>
            </Tabs>
          </StackItem>
        </Stack>
      </PageSection>
    </>
  );
};

export default NetworkDhcpPage;
