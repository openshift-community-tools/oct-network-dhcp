import { useTranslation } from 'react-i18next';
import {
  ActionGroup,
  Alert,
  Button,
  Card,
  CardBody,
  CardTitle,
  CodeBlock,
  CodeBlockCode,
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Form,
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  Divider,
  MenuSearch,
  MenuSearchInput,
  MenuToggle,
  NumberInput,
  SearchInput,
  Select,
  SelectList,
  SelectOption,
  Stack,
  StackItem,
  TextInput,
  Title,
} from '@patternfly/react-core';
import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';

import {
  DhcpServerConfig,
  DhcpServerInventoryItem,
  NetworkAttachmentDefinitionKind,
  NamespaceKind,
  buildDhcpConfigMap,
  buildDhcpDeployment,
  buildDhcpServiceAccount,
  buildDhcpScc,
  buildDhcpSccClusterRole,
  buildDhcpSccRoleBinding,
  cidrToNetmask,
  getK8sErrorMessage,
  isOvnNad,
  parseNadBridge,
  suggestGateway,
  suggestPool,
  suggestServerName,
} from '../utils/dhcp-server';
import { DhcpActionError, createDhcpServer } from '../utils/dhcp-actions';
import { Msg, dhcpSettingsWarnings, hasErrors, validateDhcpSettings, validateServerName } from '../utils/validation';
import { toYaml } from '../utils/yaml';
import dashboardLogger from '../utils/logger';

const LOG_ACTION = 'NETWORK_DHCP_CREATE';

type CreateDhcpTabProps = {
  nads: NetworkAttachmentDefinitionKind[];
  namespaces: NamespaceKind[];
  inventory: DhcpServerInventoryItem[];
};

const CreateDhcpTab: FC<CreateDhcpTabProps> = ({ nads, namespaces, inventory }) => {
  const { t } = useTranslation('plugin__oct-network-dhcp');

  /* ---- form state ---- */
  const [targetNamespace, setTargetNamespace] = useState('');
  const [nsSelectOpen, setNsSelectOpen] = useState(false);
  const [nsFilter, setNsFilter] = useState('');
  const [selectedNad, setSelectedNad] = useState('');
  const [nadSelectOpen, setNadSelectOpen] = useState(false);
  const [nadFilter, setNadFilter] = useState('');

  const [serverIp, setServerIp] = useState('');
  const [cidrPrefix, setCidrPrefix] = useState(24);
  const [poolStart, setPoolStart] = useState('');
  const [poolEnd, setPoolEnd] = useState('');
  const [leaseTime, setLeaseTime] = useState('12h');
  const [gateway, setGateway] = useState('');
  // No default: public resolvers fail on disconnected clusters, and the gateway is
  // not necessarily a resolver. Empty sends no DNS option.
  const [dnsServers, setDnsServers] = useState('');
  const [serverName, setServerName] = useState('');
  const [nameManual, setNameManual] = useState(false);

  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createSuccess, setCreateSuccess] = useState<string | null>(null);

  /* ---- derived NAD data (filtered by selected namespace + search) ---- */
  const nadOptions = useMemo(() => {
    const filtered = targetNamespace
      ? nads.filter((nad) => nad.metadata.namespace === targetNamespace)
      : nads;
    const q = nadFilter.trim().toLowerCase();
    return filtered
      .map((nad) => {
        const info = parseNadBridge(nad);
        const ovn = isOvnNad(nad);
        const label = `${nad.metadata.namespace}/${nad.metadata.name}`;
        const desc = ovn
          ? 'OVN'
          : info.bridgeName
            ? `Bridge: ${info.bridgeName}${info.vlanId !== undefined ? `, VLAN ${info.vlanId}` : ''}`
            : info.type || '';
        return { key: label, nad, description: desc, isOvn: ovn };
      })
      .filter((opt) => !q || opt.key.toLowerCase().includes(q) || opt.description.toLowerCase().includes(q))
      .sort((a, b) => a.key.localeCompare(b.key));
  }, [nads, targetNamespace, nadFilter]);

  const selectedNadObj = useMemo(
    () => nadOptions.find((o) => o.key === selectedNad)?.nad,
    [nadOptions, selectedNad],
  );

  const namespaceNames = useMemo(() => {
    const all = (namespaces || []).map((ns) => ns.metadata.name).sort();
    const q = nsFilter.trim().toLowerCase();
    return q ? all.filter((ns) => ns.toLowerCase().includes(q)) : all;
  }, [namespaces, nsFilter]);

  /* ---- auto-suggest name ---- */
  useEffect(() => {
    if (!nameManual && selectedNadObj) {
      setServerName(suggestServerName(selectedNadObj.metadata.name));
    }
  }, [selectedNadObj, nameManual]);

  /* ---- auto-suggest from server IP ---- */
  useEffect(() => {
    if (serverIp) {
      const netmask = cidrToNetmask(cidrPrefix);
      const pool = suggestPool(serverIp, netmask);
      setPoolStart(pool.start);
      setPoolEnd(pool.end);
      setGateway(suggestGateway(serverIp, netmask));
    }
  }, [serverIp, cidrPrefix]);

  /* ---- clear NAD when namespace changes ---- */
  const prevNsRef = React.useRef(targetNamespace);
  useEffect(() => {
    if (prevNsRef.current !== targetNamespace) {
      const currentNadNs = selectedNadObj?.metadata.namespace;
      if (currentNadNs && currentNadNs !== targetNamespace) {
        setSelectedNad('');
        setNameManual(false);
      }
      prevNsRef.current = targetNamespace;
    }
  }, [targetNamespace, selectedNadObj]);

  /* ---- validation ---- */
  const [errors, warnings] = useMemo(() => {
    const settings = { serverIp, prefix: cidrPrefix, poolStart, poolEnd, gateway, dnsServers, leaseTime };
    const e = validateDhcpSettings(settings);
    return [e, dhcpSettingsWarnings(settings, e)];
  }, [serverIp, cidrPrefix, poolStart, poolEnd, gateway, dnsServers, leaseTime]);
  // Incomplete servers (only a ConfigMap left) can be completed by creating the same name.
  const nameError = useMemo(
    () =>
      validateServerName(
        serverName,
        inventory.filter((s) => s.namespace === targetNamespace && !s.incomplete).map((s) => s.name),
      ),
    [serverName, inventory, targetNamespace],
  );
  const canCreate = Boolean(selectedNad && targetNamespace) && !hasErrors(errors) && !nameError;

  /** Inline error (or warning) for a field; empty required fields only disable Create. */
  const fieldError = (value: string, msg: Msg | undefined, warning?: Msg) => {
    const shown = value ? msg || warning : undefined;
    return shown ? (
      <FormHelperText>
        <HelperText>
          <HelperTextItem variant={msg ? 'error' : 'warning'}>{t(shown.key, shown.values)}</HelperTextItem>
        </HelperText>
      </FormHelperText>
    ) : null;
  };
  const validated = (value: string, msg: Msg | undefined, warning?: Msg) =>
    !value ? 'default' : msg ? 'error' : warning ? 'warning' : 'default';

  /* ---- build config ---- */
  const buildConfig = useCallback((): DhcpServerConfig => {
    return {
      serverIp,
      netmask: cidrToNetmask(cidrPrefix),
      poolStart,
      poolEnd,
      leaseTime: leaseTime || '12h',
      gateway,
      dnsServers: dnsServers.split(',').map((s) => s.trim()).filter(Boolean),
      reservations: [],
    };
  }, [serverIp, cidrPrefix, poolStart, poolEnd, leaseTime, gateway, dnsServers]);

  /* ---- preview ---- */
  const previewContent = useMemo(() => {
    if (!canCreate || !selectedNadObj) return '';
    const config = buildConfig();
    const scc = buildDhcpScc();
    const clusterRole = buildDhcpSccClusterRole();
    const sa = buildDhcpServiceAccount({
      name: serverName.trim(),
      namespace: targetNamespace,
    });
    const crb = buildDhcpSccRoleBinding({
      name: serverName.trim(),
      namespace: targetNamespace,
    });
    const cm = buildDhcpConfigMap({
      name: serverName.trim(),
      namespace: targetNamespace,
      nadName: selectedNadObj.metadata.name,
      nadNamespace: selectedNadObj.metadata.namespace,
      config,
    });
    const dep = buildDhcpDeployment({
      name: serverName.trim(),
      namespace: targetNamespace,
      nadName: selectedNadObj.metadata.name,
      nadNamespace: selectedNadObj.metadata.namespace,
      serverIp,
      netmask: cidrToNetmask(cidrPrefix),
      configMapName: serverName.trim(),
    });
    return (
      toYaml(scc as Record<string, unknown>) +
      '---\n' +
      toYaml(clusterRole as Record<string, unknown>) +
      '---\n' +
      toYaml(sa as Record<string, unknown>) +
      '---\n' +
      toYaml(crb as Record<string, unknown>) +
      '---\n' +
      toYaml(cm as Record<string, unknown>) +
      '---\n' +
      toYaml(dep as Record<string, unknown>)
    );
  }, [canCreate, selectedNadObj, buildConfig, serverName, targetNamespace, serverIp, cidrPrefix]);

  /* ---- create handler ---- */
  const handleCreate = useCallback(async () => {
    if (!canCreate || !selectedNadObj) return;
    setCreating(true);
    setCreateError(null);
    setCreateSuccess(null);

    try {
      await createDhcpServer({
        name: serverName.trim(),
        namespace: targetNamespace,
        nadName: selectedNadObj.metadata.name,
        nadNamespace: selectedNadObj.metadata.namespace,
        config: buildConfig(),
        prefix: cidrPrefix,
      });

      dashboardLogger.info(LOG_ACTION, 'Create succeeded', serverName.trim());
      setCreateSuccess(
        t('DHCP server {{name}} created in {{namespace}}', {
          name: serverName.trim(),
          namespace: targetNamespace,
        }),
      );
    } catch (err) {
      const msg = err instanceof DhcpActionError ? t(err.msg.key, err.msg.values) : getK8sErrorMessage(err);
      dashboardLogger.error(LOG_ACTION, 'Create failed', msg);
      setCreateError(msg);
    } finally {
      setCreating(false);
    }
  }, [canCreate, selectedNadObj, buildConfig, serverName, targetNamespace, cidrPrefix, t]);

  /* ---- create another ---- */
  const handleCreateAnother = useCallback(() => {
    setCreateSuccess(null);
    setCreateError(null);
    setSelectedNad('');
    setTargetNamespace('');
    setNadFilter('');
    setNsFilter('');
    setServerIp('');
    setPoolStart('');
    setPoolEnd('');
    setGateway('');
    setServerName('');
    setNameManual(false);
  }, []);

  return (
    <Stack hasGutter>
      {/* Namespace + NAD Selection Card */}
      <StackItem>
        <Card>
          <CardTitle>
            <Title headingLevel="h3">{t('Network Selection')}</Title>
          </CardTitle>
          <CardBody>
            <Form>
              <FormGroup label={t('Namespace')} fieldId="netdhcp-namespace" isRequired>
                <Select
                  id="netdhcp-namespace"
                  isOpen={nsSelectOpen}
                  onOpenChange={(open) => {
                    setNsSelectOpen(open);
                    if (!open) setNsFilter('');
                  }}
                  onSelect={(_e, value) => {
                    setTargetNamespace(value as string);
                    setNsSelectOpen(false);
                    setNsFilter('');
                  }}
                  selected={targetNamespace}
                  toggle={(toggleRef) => (
                    <MenuToggle
                      ref={toggleRef}
                      onClick={() => setNsSelectOpen(!nsSelectOpen)}
                      isExpanded={nsSelectOpen}
                      style={{ width: '100%' }}
                    >
                      {targetNamespace || t('Select a namespace')}
                    </MenuToggle>
                  )}
                >
                  <MenuSearch>
                    <MenuSearchInput>
                      <SearchInput
                        value={nsFilter}
                        onChange={(_e, val) => setNsFilter(val)}
                        onClear={() => setNsFilter('')}
                        placeholder={t('Filter namespaces...')}
                        aria-label={t('Filter namespaces')}
                      />
                    </MenuSearchInput>
                  </MenuSearch>
                  <Divider />
                  <SelectList>
                    {namespaceNames.map((ns) => (
                      <SelectOption key={ns} value={ns}>
                        {ns}
                      </SelectOption>
                    ))}
                    {namespaceNames.length === 0 && (
                      <SelectOption isDisabled value="">
                        {t('No matching namespaces')}
                      </SelectOption>
                    )}
                  </SelectList>
                </Select>
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem>
                      {t('Select the namespace first. NADs will be filtered to this namespace.')}
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              </FormGroup>

              <FormGroup label={t('Network Attachment Definition')} fieldId="netdhcp-nad" isRequired>
                <Select
                  id="netdhcp-nad"
                  isOpen={nadSelectOpen}
                  onOpenChange={(open) => {
                    setNadSelectOpen(open);
                    if (!open) setNadFilter('');
                  }}
                  onSelect={(_e, value) => {
                    setSelectedNad(value as string);
                    setNadSelectOpen(false);
                    setNadFilter('');
                    setNameManual(false);
                  }}
                  selected={selectedNad}
                  toggle={(toggleRef) => (
                    <MenuToggle
                      ref={toggleRef}
                      onClick={() => setNadSelectOpen(!nadSelectOpen)}
                      isExpanded={nadSelectOpen}
                      isDisabled={!targetNamespace}
                      style={{ width: '100%' }}
                    >
                      {selectedNad || (targetNamespace ? t('Select a NAD') : t('Select a namespace first'))}
                    </MenuToggle>
                  )}
                >
                  <MenuSearch>
                    <MenuSearchInput>
                      <SearchInput
                        value={nadFilter}
                        onChange={(_e, val) => setNadFilter(val)}
                        onClear={() => setNadFilter('')}
                        placeholder={t('Filter NADs...')}
                        aria-label={t('Filter NADs')}
                      />
                    </MenuSearchInput>
                  </MenuSearch>
                  <Divider />
                  <SelectList>
                    {nadOptions.map((opt) => (
                      <SelectOption
                        key={opt.key}
                        value={opt.key}
                        description={opt.description}
                      >
                        {opt.key}
                      </SelectOption>
                    ))}
                    {nadOptions.length === 0 && (
                      <SelectOption isDisabled value="">
                        {targetNamespace
                          ? t('No NADs found in {{namespace}}', { namespace: targetNamespace })
                          : t('No NADs found')}
                      </SelectOption>
                    )}
                  </SelectList>
                </Select>
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem>
                      {t('The NAD network where the DHCP server will operate. Filtered to the selected namespace.')}
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              </FormGroup>
            </Form>
          </CardBody>
        </Card>
      </StackItem>

      {/* IP Configuration Card */}
      <StackItem>
        <Card>
          <CardTitle>
            <Title headingLevel="h3">{t('IP Configuration')}</Title>
          </CardTitle>
          <CardBody>
            <Form>
              <div className="netdhcp-inline-fields">
                <FormGroup label={t('Server IP')} fieldId="netdhcp-server-ip" isRequired>
                  <TextInput
                    id="netdhcp-server-ip"
                    value={serverIp}
                    onChange={(_e, value) => setServerIp(value.trim())}
                    placeholder="192.0.2.2"
                    validated={validated(serverIp, errors.serverIp)}
                  />
                  {fieldError(serverIp, errors.serverIp)}
                </FormGroup>
                <FormGroup label={t('CIDR Prefix')} fieldId="netdhcp-cidr">
                  <NumberInput
                    id="netdhcp-cidr"
                    value={cidrPrefix}
                    min={1}
                    max={30}
                    onChange={(e) => {
                      const val = parseInt((e.target as HTMLInputElement).value, 10);
                      setCidrPrefix(isNaN(val) ? 24 : val);
                    }}
                    onMinus={() => setCidrPrefix(Math.max(1, cidrPrefix - 1))}
                    onPlus={() => setCidrPrefix(Math.min(30, cidrPrefix + 1))}
                    widthChars={4}
                    validated={errors.prefix ? 'error' : 'default'}
                  />
                  {fieldError(String(cidrPrefix), errors.prefix)}
                </FormGroup>
              </div>
              <FormHelperText>
                <HelperText>
                  <HelperTextItem>
                    {t('The static IP the dnsmasq pod will receive on the NAD network.')}
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </Form>
          </CardBody>
        </Card>
      </StackItem>

      {/* DHCP Pool Card */}
      <StackItem>
        <Card>
          <CardTitle>
            <Title headingLevel="h3">{t('DHCP Pool')}</Title>
          </CardTitle>
          <CardBody>
            <Form>
              <div className="netdhcp-inline-fields">
                <FormGroup label={t('Pool Start')} fieldId="netdhcp-pool-start" isRequired>
                  <TextInput
                    id="netdhcp-pool-start"
                    value={poolStart}
                    onChange={(_e, value) => setPoolStart(value.trim())}
                    placeholder="192.0.2.10"
                    validated={validated(poolStart, errors.poolStart, warnings.poolStart)}
                  />
                  {fieldError(poolStart, errors.poolStart, warnings.poolStart)}
                </FormGroup>
                <FormGroup label={t('Pool End')} fieldId="netdhcp-pool-end" isRequired>
                  <TextInput
                    id="netdhcp-pool-end"
                    value={poolEnd}
                    onChange={(_e, value) => setPoolEnd(value.trim())}
                    placeholder="192.0.2.254"
                    validated={validated(poolEnd, errors.poolEnd)}
                  />
                  {fieldError(poolEnd, errors.poolEnd)}
                </FormGroup>
                <FormGroup label={t('Lease Time')} fieldId="netdhcp-lease">
                  <TextInput
                    id="netdhcp-lease"
                    value={leaseTime}
                    onChange={(_e, value) => setLeaseTime(value.trim())}
                    placeholder="12h"
                    validated={validated(leaseTime, errors.leaseTime)}
                  />
                  {fieldError(leaseTime, errors.leaseTime)}
                </FormGroup>
              </div>
              <FormHelperText>
                <HelperText>
                  <HelperTextItem>
                    {t('Auto-suggested from server IP subnet. Lease time examples: 12h, 1d, infinite.')}
                  </HelperTextItem>
                </HelperText>
              </FormHelperText>
            </Form>
          </CardBody>
        </Card>
      </StackItem>

      {/* Gateway + DNS Card */}
      <StackItem>
        <Card>
          <CardTitle>
            <Title headingLevel="h3">{t('Gateway & DNS')}</Title>
          </CardTitle>
          <CardBody>
            <Form>
              <FormGroup label={t('Gateway')} fieldId="netdhcp-gateway">
                <TextInput
                  id="netdhcp-gateway"
                  value={gateway}
                  onChange={(_e, value) => setGateway(value.trim())}
                  placeholder="192.0.2.1"
                  validated={validated(gateway, errors.gateway, warnings.gateway)}
                />
                {fieldError(gateway, errors.gateway, warnings.gateway)}
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem>{t('Default gateway for DHCP clients.')}</HelperTextItem>
                  </HelperText>
                </FormHelperText>
              </FormGroup>
              <FormGroup label={t('DNS Servers')} fieldId="netdhcp-dns">
                <TextInput
                  id="netdhcp-dns"
                  value={dnsServers}
                  onChange={(_e, value) => setDnsServers(value)}
                  placeholder="192.0.2.53"
                  validated={validated(dnsServers, errors.dnsServers)}
                />
                {fieldError(dnsServers, errors.dnsServers)}
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem>{t('Optional. Comma-separated DNS server IPs handed to clients. Leave empty to send no DNS servers.')}</HelperTextItem>
                  </HelperText>
                </FormHelperText>
              </FormGroup>
            </Form>
          </CardBody>
        </Card>
      </StackItem>

      {/* Server Name Card */}
      <StackItem>
        <Card>
          <CardTitle>
            <Title headingLevel="h3">{t('Server Name')}</Title>
          </CardTitle>
          <CardBody>
            <Form>
              <FormGroup label={t('Server Name')} fieldId="netdhcp-name" isRequired>
                <TextInput
                  id="netdhcp-name"
                  value={serverName}
                  onChange={(_e, value) => {
                    setServerName(value);
                    setNameManual(true);
                  }}
                  validated={validated(serverName, nameError)}
                />
                {fieldError(serverName, nameError)}
                <FormHelperText>
                  <HelperText>
                    <HelperTextItem>
                      {t('Auto-suggested from NAD name. Editable. Used for both the ConfigMap and Deployment.')}
                    </HelperTextItem>
                  </HelperText>
                </FormHelperText>
              </FormGroup>
            </Form>
          </CardBody>
        </Card>
      </StackItem>

      {/* Review + Create Card */}
      <StackItem>
        <Card>
          <CardTitle>
            <Title headingLevel="h3">{t('Review & Create')}</Title>
          </CardTitle>
          <CardBody>
            <Stack hasGutter>
              <StackItem>
                <DescriptionList isHorizontal columnModifier={{ default: '2Col' }}>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('NAD')}</DescriptionListTerm>
                    <DescriptionListDescription>{selectedNad || '—'}</DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('Target Namespace')}</DescriptionListTerm>
                    <DescriptionListDescription>{targetNamespace || '—'}</DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('Server IP')}</DescriptionListTerm>
                    <DescriptionListDescription>
                      {serverIp ? `${serverIp}/${cidrPrefix}` : '—'}
                    </DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('DHCP Pool')}</DescriptionListTerm>
                    <DescriptionListDescription>
                      {poolStart && poolEnd ? `${poolStart} – ${poolEnd}` : '—'}
                    </DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('Gateway')}</DescriptionListTerm>
                    <DescriptionListDescription>{gateway || '—'}</DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('DNS Servers')}</DescriptionListTerm>
                    <DescriptionListDescription>{dnsServers || '—'}</DescriptionListDescription>
                  </DescriptionListGroup>
                  <DescriptionListGroup>
                    <DescriptionListTerm>{t('Server Name')}</DescriptionListTerm>
                    <DescriptionListDescription>{serverName || '—'}</DescriptionListDescription>
                  </DescriptionListGroup>
                </DescriptionList>
              </StackItem>

              {previewContent && (
                <StackItem>
                  <Title headingLevel="h4">{t('YAML Preview')}</Title>
                  <div className="netdhcp-review-yaml">
                    <CodeBlock>
                      <CodeBlockCode>{previewContent}</CodeBlockCode>
                    </CodeBlock>
                  </div>
                </StackItem>
              )}

              <StackItem>
                <Alert
                  variant="info"
                  isInline
                  title={t('Security capabilities')}
                >
                  {t('The DHCP server requires NET_RAW, NET_BIND_SERVICE, and NET_ADMIN capabilities. A dedicated SCC (oct-dhcp-netraw) will be created cluster-wide and granted to the server\'s ServiceAccount by a RoleBinding in the target namespace, which is removed when the server is deleted. Anyone who can create pods in that namespace can run them with this ServiceAccount: prefer a namespace used only for DHCP servers.')}
                </Alert>
              </StackItem>

              {createError && (
                <StackItem>
                  <Alert variant="danger" title={t('Failed to create DHCP server')} isInline>
                    {createError}
                  </Alert>
                </StackItem>
              )}

              {createSuccess && (
                <StackItem>
                  <Alert variant="success" title={t('DHCP server created')} isInline>
                    {createSuccess}
                  </Alert>
                </StackItem>
              )}

              <StackItem>
                <div className="netdhcp-actions">
                  <ActionGroup>
                    <Button
                      variant="primary"
                      onClick={handleCreate}
                      isDisabled={creating || !canCreate || Boolean(createSuccess)}
                      isLoading={creating}
                    >
                      {creating ? t('Creating...') : t('Create')}
                    </Button>
                    {createSuccess && (
                      <Button variant="secondary" onClick={handleCreateAnother}>
                        {t('Create another')}
                      </Button>
                    )}
                  </ActionGroup>
                </div>
              </StackItem>
            </Stack>
          </CardBody>
        </Card>
      </StackItem>
    </Stack>
  );
};

export default CreateDhcpTab;
