# AGENTS.md — Network DHCP (OCT extension)

This is **OpenShift Community Tools (OCT)**, a **community project**, not an official Red Hat supported product. Do not describe it as official Red Hat software.

This repository is the **Network DHCP** ConsolePlugin: create and manage dnsmasq DHCP servers on NAD VLAN networks. It is **not** the OCT storefront. Catalog hubs live in `oct-storefront`. Network Bond lives in `oct-network-bond`. Network Bridge lives in `oct-network-bridge`. Network VLAN lives in `oct-network-vlan`. Bare Metal Hosts lives in `oct-baremetal`.

## How this module fits OCT

This repository is an OCT extension. Build and release it as the guide says: **[Building an OCT extension](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md)** (oct-storefront `docs/extension-standard.md`). When this file and the guide disagree, the guide wins; fix this file. The exception: released identifiers on the do-not-break list below (routes, proxy aliases, ports, Service and ServiceAccount names) stay as they are, even where they differ from the guide's conventions.

- **Shape:** plugin-only. The page does its work in the browser with the signed-in user's own permissions (console SDK); no backend, no companions. The DHCP servers are created at runtime by the page, with the user's credentials; they are not part of the install (their image is named in `src/utils/dhcp-server.ts`).
- **Catalog entry:** oct-storefront `catalog/tools/oct-network-dhcp.yaml`. After editing it, run `python3 scripts/gen-catalog.py` there; `catalog/community.yaml` is generated from the tool files and never edited by hand.
- **Current release model:** plugin-only rows (no manifest of their own). The storefront installs them from its bundled plugin manifest, `catalog/deploy/oct-network-dhcp.yaml` (`deploy/install.yaml` here is the same file), and sets the row's image on the plugin Deployment. A release is the two image tags, the `v<x.y.z>` tag and a catalog pull request with two rows ([guide, 3.7](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#37-release-images-bundle-tag-catalog-pull-request)); in that pull request also bump the plugin image in `catalog/deploy/oct-network-dhcp.yaml`, which `scripts/validate-catalog.sh` checks against the newest row. No storefront release is needed. A change to the manifests themselves (not only the image) changes that file, and reaches clusters only with a storefront release.

## Identifiers

| | Value |
| --- | --- |
| Plugin ID / ConsolePlugin / `package.json` `consolePlugin.name` | **`oct-network-dhcp`** |
| Image | `quay.io/openshift-community-tools/oct-network-dhcp:1.2.0-ocp4.22` (`<semver>-ocp<major.minor>`) |
| i18n | `plugin__oct-network-dhcp` |

Display name is **Network DHCP**. No PVC or discovery sidecar for the plugin itself.

**Current version:** `1.2.0` (package.json / consolePlugin.version).

## Architecture (short)

| Piece | Role |
| --- | --- |
| Console dynamic plugin (`src/`, `console-extensions.json`) | DHCP server management route. Kubernetes API via Console SDK. |
| Plugin nginx container (`Containerfile`, `deploy/`) | Serves webpack `dist/`. ConsolePlugin **oct-network-dhcp**. |

No sidecar for the plugin. The plugin creates Deployments that run a companion dnsmasq container image on the cluster.

## Exposed modules

| Module | Route | Description |
| --- | --- | --- |
| `NetworkDhcpPage` | `/community-tools/network/dhcp` | Two-tab page: **Create DHCP Server** (NAD picker, IP config, pool, gateway, DNS, review + create) and **Manage DHCP Servers** (server list, detail panel, edit settings, reservations with VM discovery). |

## What this plugin creates

- **SecurityContextConstraints** `oct-dhcp-netraw` — custom cluster-wide SCC allowing `NET_RAW`, `NET_BIND_SERVICE`, and `NET_ADMIN` capabilities (created once, reused by all DHCP servers)
- **ClusterRole** `oct-dhcp-netraw-use` — grants `use` verb on the custom SCC (created once)
- **ServiceAccount** per DHCP server — scoped to the target namespace
- **RoleBinding** `dhcp-<server>-scc` per DHCP server, in its namespace — binds the ServiceAccount to the custom SCC ClusterRole (removed on delete). Releases up to 1.0.6 used a ClusterRoleBinding; the page replaces those on load (`migrateLegacyDhcp` in `src/utils/dhcp-actions.ts`), and narrows an old SCC once every server Deployment fits the current one
- **ConfigMap** with `dnsmasq.conf` content for DHCP server configuration
- **Deployment** running the `oct-network-dhcp-server` (dnsmasq) container as root (UID 0), attached to a NAD network via Multus annotation, with `NET_RAW`, `NET_BIND_SERVICE`, and `NET_ADMIN` capabilities
- Labels: `app.kubernetes.io/managed-by: oct-network-dhcp`, `communitytools.io/extension: oct-network-dhcp`, `oct-dhcp/nad-name`, `oct-dhcp/nad-namespace`
- Create and delete are retryable (`src/utils/dhcp-actions.ts`): existing objects are kept or skipped, a leftover labelled ConfigMap is reused, and a ConfigMap without a Deployment is listed as an *Incomplete* server. Servers are identified by `namespace/name` everywhere (suggested names repeat across namespaces).

## Companion images

The plugin creates Deployments that reference a sidecar image with its own independent version.

| Image | Current version | Quay repo |
| --- | --- | --- |
| `oct-network-dhcp-server` | **1.0.1** | `quay.io/openshift-community-tools/oct-network-dhcp-server` |

The dnsmasq server version (`1.0.1`) is independent of the plugin version (`1.2.0`). The server image is not in the install manifest: the page names it (`DHCP_SERVER_IMAGE` in `src/utils/dhcp-server.ts`) when it creates a server. A new server image therefore ships with a plugin release that bumps that constant, after the image is public; nothing changes in the storefront's `catalog/deploy/oct-network-dhcp.yaml` for it. Keep it public: Add has no pull secret, and neither do the servers.

## K8s resources watched/created

| Resource | Scope | Purpose |
| --- | --- | --- |
| `NetworkAttachmentDefinition` (k8s.cni.cncf.io/v1) | namespaced | NAD picker for target network |
| `Namespace` (v1) | cluster | Namespace picker for target namespace |
| `Deployment` (apps/v1) | namespaced | Create/manage dnsmasq server Deployments |
| `ConfigMap` (v1) | namespaced | Store dnsmasq.conf configuration |
| `VirtualMachineInstance` (kubevirt.io/v1) | namespaced | Discover VM MACs for DHCP reservations |
| `Pod` (v1) | namespaced | Monitor DHCP server pod status |
| `SecurityContextConstraints` (security.openshift.io/v1) | cluster | Create the `oct-dhcp-netraw` SCC |
| `ClusterRole` (rbac.authorization.k8s.io/v1) | cluster | Create the `oct-dhcp-netraw-use` role |

The NAD, Namespace, Deployment, ConfigMap and Pod watches are cluster-wide. A watch that fails counts as loaded, so the page never spins forever: a 403 (a user without cluster-wide list rights) shows which lists are missing (`failedWatches`) and the page renders what it can. Without the namespace list, the namespace picker offers the namespaces of the visible NADs (`pickerNamespaces`). Without the Deployment list, no server is called *Incomplete* (`listDhcpServers(..., { deployments: true })`), the Manage tab says "Server list unavailable" and Save and Delete are off, since a running server could not be told from a leftover; without the Pod list, pod state is `Unknown`, not `No pods`.

## DHCP server architecture

Each DHCP server consists of:
1. A **SecurityContextConstraints** `oct-dhcp-netraw` (cluster-scoped, shared by all DHCP servers) — allows `NET_RAW`, `NET_BIND_SERVICE`, `NET_ADMIN`
2. A **ClusterRole** `oct-dhcp-netraw-use` (cluster-scoped, shared) — grants `use` on the SCC
3. A **ServiceAccount** per server (namespaced)
4. A **RoleBinding** per server, in its namespace — binds the SA to the ClusterRole
5. A **ConfigMap** containing `dnsmasq.conf` with pool range, gateway, DNS, and static reservations (`port=0`: DHCP only, no DNS service). Every value is validated first (`src/utils/validation.ts`)
6. A **Deployment** running the `oct-network-dhcp-server` image (dnsmasq) as root (UID 0), attached to the target NAD network via Multus `k8s.v1.cni.cncf.io/networks` annotation with a static IP
7. An **emptyDir** volume at `/var/lib/dnsmasq/` for the lease file
8. `securityContext.capabilities.add: ['NET_RAW', 'NET_BIND_SERVICE', 'NET_ADMIN']` and `runAsUser: 0` — dnsmasq needs raw sockets, privileged port 67 binding, and network administration; `automountServiceAccountToken: false` (dnsmasq never calls the API)

## OpenShift and extension versions

Two axes in the catalog: git tag **`v1.x.x`** (semver) and optional branch **`ocp-X.Y`** when PatternFly or APIs diverge. Image tags **always** `<semver>-ocp<major.minor>` (e.g. `1.0.0-ocp4.22`). Storefront Add installs the newest stable semver compatible with the cluster; Update is explicit; one ConsolePlugin name runs one version.

- Git: `main` tracks the newest supported minor (currently **4.22**). Optional `ocp-4.22`, `ocp-4.21`.
- Images: `oct-network-dhcp:1.2.0-ocp4.22` and `:1.2.0-ocp4.21`. **Always publish both** OpenShift minor tags (same digest if bits match). Catalog `versions[].image` must be the combined tag.
- PatternFly 6 on 4.22; do not mix PF majors on one branch.

## Navigation (React Router v6 via v5-compat)

Uses `useNavigate` from `react-router-dom-v5-compat` (^6.30.0). Breadcrumb and "Back to Network" navigate to `/community-tools/network`. Route registered at `/community-tools/network/dhcp` via `console-extensions.json`.

This plugin **does not** register the Community Tools section or hubs. Open from the storefront Network hub.

## PatternFly 6

No PatternFly CSS imports. CSS prefix `netdhcp-`.

## No environment-specific hardcoding

Never bake in lab networks, StorageClasses, hostnames, or similar. NADs, IPs, and DHCP configuration come from the user's form and live cluster state. See `.cursor/rules/oct-no-env-hardcoding.mdc`.

## Catalog tile

Storefront `catalog/tools/oct-network-dhcp.yaml` (run `scripts/gen-catalog.py` after editing it): `metadata.name: oct-network-dhcp`, `consolePlugin: oct-network-dhcp`, `spec.href: /community-tools/network/dhcp` (must match `console-extensions.json`), `spec.versions[]` with semver + `openshift` and a **public combined image tag that exists**.

## Add must go Ready

Storefront **Add** can succeed while the plugin never becomes Ready (**Open** 404s). Follow **oct-storefront** `docs/extension-standard.md`: catalog `versions[].image` must be the **combined** tag `<semver>-ocp<major.minor>`, **exist**, and be **public** (no pull secret); confirm the plugin Deployment is Running. This plugin has no PVC or discovery sidecar.

## Do-not-break list

Do **not** change unless you are deliberately migrating a live cluster:

- Route `/community-tools/network/dhcp`
- DHCP server create/manage and dnsmasq config generation behavior
- Plugin ID `oct-network-dhcp`

## Verify

```bash
yarn install
yarn verify   # ts-check, check-i18n, check-repo, test (vitest), build (same as CI)
```

`yarn check-i18n --fix` adds missing translation keys. Contributor workflow and the maintainer-only release steps: [CONTRIBUTING.md](CONTRIBUTING.md).
