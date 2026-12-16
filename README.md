# Network DHCP (OpenShift Community Tools)

**Community project. Not officially supported by Red Hat.**

Standalone OpenShift Console plugin that creates and manages dnsmasq DHCP servers on NAD VLAN networks. Deploys a dnsmasq container attached to the target network via Multus, with configurable DHCP pools, gateways, DNS servers, and static MAC reservations (including VM discovery from KubeVirt VirtualMachineInstances).

- **Plugin ID:** `oct-network-dhcp`
- **Version:** `1.3.0`
- **Image:** `quay.io/openshift-community-tools/oct-network-dhcp:1.3.0-ocp4.22` and `:1.3.0-ocp4.21` (`<semver>-ocp<major.minor>`; always publish both minors)

Validated on OpenShift **4.22** (PatternFly 6). Open from **Community Tools → Network** after the storefront (`oct-storefront`) and this plugin are enabled.

## Features

- **NAD Selection:** Pick any NetworkAttachmentDefinition from cluster namespaces as the target network.
- **DHCP Server Creation:** Deploys a dnsmasq container with a Multus-attached static IP on the target NAD.
- **Pool Configuration:** Configurable DHCP range, gateway, DNS servers, and lease time.
- **VM Discovery:** Discovers VirtualMachineInstance MACs on the target NAD for static DHCP reservations.
- **Server Management:** List, edit, and delete DHCP servers. Modify pool settings and reservations.
- **Inventory:** Lists DHCP servers managed by this tool (label `app.kubernetes.io/managed-by: oct-network-dhcp`).

## Security: what each DHCP server is allowed to do

dnsmasq needs raw sockets, UDP port 67 and permission to set its own address on
the NAD interface, so each server runs as root with `NET_RAW`, `NET_BIND_SERVICE`
and `NET_ADMIN` (no privilege escalation, the runtime's default seccomp profile,
no host network, no API token). The page creates:

- the cluster-wide SCC `oct-dhcp-netraw` and the ClusterRole `oct-dhcp-netraw-use`
  that grants its use (shared by all servers, removed with the last server);
- per server, in the target namespace: a ServiceAccount `dhcp-<server>`, a
  RoleBinding `dhcp-<server>-scc` that grants that ServiceAccount the SCC, a
  ConfigMap with `dnsmasq.conf` and the Deployment.

All of them carry `app.kubernetes.io/managed-by: oct-network-dhcp` and
`communitytools.io/extension: oct-network-dhcp`. With the storefront's admission
policy pack, approve `oct-network-dhcp` in `approvedSCCs`.

**The SCC goes with the ServiceAccount, not with the DHCP pod.** Anyone who can
create pods in the server's namespace can create a pod that uses the
`dhcp-<server>` ServiceAccount and runs as root with those three capabilities
on any network attached there. Create DHCP servers in a namespace used only for
them (with its NADs), and give only the people who manage the DHCP servers the
right to create pods there.

dnsmasq serves DHCP only (`port=0`): it does not run a DNS service. The DNS
servers you enter are handed to clients directly; leave the field empty to send
none.

## Upgrading from earlier releases

**1.3.0** is the first release with its own install bundle, and needs storefront
1.7.0 or later. The plugin pod now runs with a read-only root filesystem and no
API token, and a NetworkPolicy lets only the console reach it, like the other
network tools. The page and the DHCP servers are unchanged.

When a cluster admin opens the page, it brings objects left by releases up to
1.0.6 up to date, once per page load, and says what it changed:

- the `oct-dhcp-netraw` SCC gets the current definition (no privilege
  escalation, UID 0 only, no PVC volumes, default seccomp profile) and the
  `communitytools.io/extension` label. The page first checks that every
  existing DHCP server Deployment is admitted by it; if one is not, the SCC is
  left as it is and the page names the server;
- each per-server ClusterRoleBinding is replaced by a RoleBinding in the
  server's namespace.

Running DHCP pods are not restarted. Servers created before 1.2.0 still
run the DNS forwarder and mount an API token until their next **Save** in
**Manage DHCP Servers**, which restarts the pod with `port=0` and no token.

**Check DNS before that first Save.** An old server with no DNS servers set
hands clients the DHCP pod's own address as their DNS server. After the Save it
sends no DNS server at all, so clients that relied on the pod for DNS lose it
at their next lease renewal. Enter the DNS servers clients should use before
you save.

Users without the rights to change the SCC and the bindings see no change.

If a create or delete stops halfway, the server shows in **Manage DHCP Servers**
as *Incomplete*. Delete it to remove what is left, or create it again with the
same name and namespace.

## Navigation

Route: `/community-tools/network/dhcp`. Uses `useNavigate` from `react-router-dom-v5-compat`.

```bash
yarn install
yarn build
```

Deploy: edit the image in `deploy/install.yaml`, `oc apply -f deploy/install.yaml` (only when asked), then enable `oct-network-dhcp` in `consoles.operator.openshift.io/cluster` `spec.plugins` (or use the storefront **Add** action).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): setup, `yarn verify`, testing on your own cluster, the project rules and what maintainers do at release.

Do **not** hardcode environment-specific values (IPs, CIDRs, NAD names, StorageClasses, hostnames). The UI reads live NADs and VMIs; the user supplies the DHCP configuration. See the guide's rule ([8.6](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#86-no-environment-hardcoding)).
