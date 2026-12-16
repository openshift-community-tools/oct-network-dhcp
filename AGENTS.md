# AGENTS.md — Network DHCP (OCT extension)

This is **OpenShift Community Tools (OCT)**, a **community project**, not an official Red Hat supported product. Do not describe it as official Red Hat software.

This repository is the **Network DHCP** ConsolePlugin: create and manage dnsmasq DHCP servers on NAD VLAN networks. It is **not** the OCT storefront. Catalog hubs live in `oct-storefront`. Network Bond lives in `oct-network-bond`. Network Bridge lives in `oct-network-bridge`. Network VLAN lives in `oct-network-vlan`. Bare Metal Hosts lives in `oct-baremetal`.

## How this module fits OCT

This repository is an OCT extension. Build and release it as the guide says: **[Building an OCT extension](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md)** (oct-storefront `docs/extension-standard.md`). When this file and the guide disagree, the guide wins; fix this file. The exception: released identifiers on the do-not-break list below (routes, proxy aliases, ports, Service and ServiceAccount names) stay as they are, even where they differ from the guide's conventions.

- **Shape:** plugin-only. The page does its work in the browser with the signed-in user's own permissions (console SDK); no backend, no companions. The DHCP servers are created at runtime by the page, with the user's credentials; they are not part of the install (their image is named in `src/utils/dhcp-server.ts`).
- **Catalog entry:** oct-storefront `catalog/tools/oct-network-dhcp.yaml`. After editing it, run `python3 scripts/gen-catalog.py` there; `catalog/community.yaml` is generated from the tool files and never edited by hand.
- **Current release model: module-owned bundle, since 1.3.0.** Each release publishes a digest-pinned `deploy/bundle.yaml`, rendered from `deploy/install.yaml`, at its `v<x.y.z>` tag, and the catalog rows pin it by `deployURL` and `deploySHA256`. A release needs a catalog pull request but no storefront release ("Releasing" below). The storefront's `catalog/deploy/oct-network-dhcp.yaml` is frozen at 1.2.0, which the older rows still install from: never regenerate it or bump its image.

## Identifiers

| | Value |
| --- | --- |
| Plugin ID / ConsolePlugin / `package.json` `consolePlugin.name` | **`oct-network-dhcp`** |
| Image | `quay.io/openshift-community-tools/oct-network-dhcp:1.3.0-ocp4.22` (`<semver>-ocp<major.minor>`) |
| i18n | `plugin__oct-network-dhcp` |

Display name is **Network DHCP**. No PVC or discovery sidecar for the plugin itself.

**Current version:** `1.3.0` (package.json / consolePlugin.version).

## Architecture (short)

| Piece | Role |
| --- | --- |
| Console dynamic plugin (`src/`, `console-extensions.json`) | DHCP server management route. Kubernetes API via Console SDK. |
| Plugin nginx container (`Containerfile`, `deploy/`) | Serves webpack `dist/`. ConsolePlugin **oct-network-dhcp**. |

**Plugin hardening** (`deploy/install.yaml`, from 1.3.0, the same as the other plugin-only network tools): non-root, no privilege escalation, all capabilities dropped, `seccompProfile: RuntimeDefault`, `readOnlyRootFilesystem` with emptyDirs for `/tmp` and `/var/cache/nginx` (nginx crash-loops without them), `automountServiceAccountToken: false`, and a NetworkPolicy that admits only the console (`openshift-console`) on port 9443.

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

The dnsmasq server version (`1.0.1`) is independent of the plugin version (`1.3.0`). The server image is not in the install manifest: the page names it (`DHCP_SERVER_IMAGE` in `src/utils/dhcp-server.ts`) when it creates a server. A new server image therefore ships with a plugin release that bumps that constant, after the image is public; nothing changes in `deploy/` for it. Keep it public: Add has no pull secret, and neither do the servers.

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
- Images: `oct-network-dhcp:1.3.0-ocp4.22` and `:1.3.0-ocp4.21`. **Always publish both** OpenShift minor tags (same digest if bits match). Catalog `versions[].image` must be the combined tag.
- PatternFly 6 on 4.22; do not mix PF majors on one branch.

## Navigation (React Router v6 via v5-compat)

Uses `useNavigate` from `react-router-dom-v5-compat` (^6.30.0). Breadcrumb and "Back to Network" navigate to `/community-tools/network`. Route registered at `/community-tools/network/dhcp` via `console-extensions.json`.

This plugin **does not** register the Community Tools section or hubs. Open from the storefront Network hub.

## PatternFly 6

No PatternFly CSS imports. CSS prefix `netdhcp-`.

## No environment-specific hardcoding

Never bake in lab networks, StorageClasses, hostnames, or similar. NADs, IPs, and DHCP configuration come from the user's form and live cluster state. See the guide's rule ([8.6](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#86-no-environment-hardcoding)).

## Catalog tile

Storefront `catalog/tools/oct-network-dhcp.yaml` (run `scripts/gen-catalog.py` after editing it): `metadata.name: oct-network-dhcp`, `consolePlugin: oct-network-dhcp`, `spec.href: /community-tools/network/dhcp` (must match `console-extensions.json`), `spec.versions[]` with semver + `openshift` and a **public combined image tag that exists**.

## Add must go Ready

Storefront **Add** can succeed while the plugin never becomes Ready (**Open** 404s). Follow **oct-storefront** `docs/extension-standard.md`: catalog `versions[].image` must be the **combined** tag `<semver>-ocp<major.minor>`, **exist**, and be **public** (no pull secret); confirm the plugin Deployment is Running. This plugin has no PVC or discovery sidecar.

## Do-not-break list

Do **not** change unless you are deliberately migrating a live cluster:

- Route `/community-tools/network/dhcp`
- DHCP server create/manage and dnsmasq config generation behavior
- Plugin ID `oct-network-dhcp`

## Releasing

From 1.3.0 on, Network DHCP is a **module-owned release**: this repository publishes its own install bundle, `deploy/bundle.yaml`, at its `v<version>` tag, and the storefront catalog rows point at that commit. **A release needs no storefront release:** no storefront version bump, image or tag, only a catalog pull request with the new rows. The steps follow the guide, [3.7](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#37-release-images-bundle-tag-catalog-pull-request); the storefront side is in its AGENTS.md ("Module-owned bundles").

- **The bundle:** `deploy/bundle.yaml` is generated by the storefront's `scripts/render-module-bundle.sh` from `deploy/install.yaml`. It pins every container image to `tag@sha256` (the lookup is anonymous, so it also proves the images are public). Never edit it by hand: change the manifests and render again at the next release. Between releases it stays at the last release, while `deploy/` on `main` may move ahead.
- **The rows** (one per OpenShift minor) keep the plain combined tag in `image` and add `gitRef: v<version>`, `deployURL` (the raw GitHub URL of `deploy/bundle.yaml` at the 40-hex commit the tag names), `deploySHA256` (the file's sha256) and `minStorefront: "1.7.0"`. Both rows share the bundle, so the `-ocp4.21` and `-ocp4.22` plugin tags must be the same build (the render script refuses otherwise).
- **The storefront's copy is frozen:** its `catalog/deploy/oct-network-dhcp.yaml` stays at 1.2.0, which the older rows still install from. Never regenerate it or bump its image.
- **A published release never changes:** never move a tag and never change a published row; fix a mistake with a new version.
- **Module CI** (the `module-bundle` job in `.github/workflows/ci.yml`, the storefront's reusable `module-bundle.yml`; the guide's [4.1](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#41-without-a-cluster)): on every pull request it checks `deploy/` against `spec.security` in the storefront's `catalog/tools/oct-network-dhcp.yaml` and the module rules, so a change beyond the declaration fails here, not in the catalog pull request. If the tool really needs more, widen `spec.security` in a storefront catalog pull request first, then rerun. On a `v*` tag it also checks the release bundle (committed, pinned, public, the tag's version, no drift from its sources) and puts its sha256 and the catalog rows in the job summary. Locally, from a storefront checkout: `yarn check-module --tool oct-network-dhcp --module <this repository>` (add `--tag v<x.y.z>` with the tag checked out).

**Steps (maintainers):**

1. **Bump** the version: `package.json` in both places, the plugin image in `deploy/install.yaml`, README and this file.
2. **Publish images:** `oct-network-dhcp:<version>-ocp4.22` and `-ocp4.21` on one digest, public. Never overwrite a published tag.
3. **Render** from a clean checkout (needs git, Python 3 with PyYAML and `skopeo`; no credentials):

   ```bash
   <storefront>/scripts/render-module-bundle.sh --tool oct-network-dhcp --version <x.y.z> \
     deploy/install.yaml
   ```

   It writes `deploy/bundle.yaml` and prints its sha256. It never builds, pushes, commits or tags.
4. **Commit** `deploy/bundle.yaml` alone, open a pull request and squash-merge it.
5. **Tag** `v<x.y.z>` (annotated) on the squash commit and push the tag. Never create a branch with that name. Module CI runs on the tag and must pass; its summary shows the sha256 and the rows.
6. **Render again** with the same command, with `main` checked out at that commit: it prints the two catalog rows.
7. **Catalog pull request** in the storefront, from the checkout you rendered with: add the rows at the top of `versions` in `catalog/tools/oct-network-dhcp.yaml` (keep the older rows), run `python3 scripts/gen-catalog.py`, `yarn security-check --strict --local-bundles`, `scripts/validate-catalog.sh` and `yarn verify` (guide, 3.7, step 7). Then a maintainer seeds the public API; clusters on storefront 1.7.0 or later see the release within their one-hour sync.

**Limits of the storefront's apply engine** for anything in the bundle: never change an existing binding's `roleRef` or a Deployment's selector, use only kinds the storefront can apply, and put nothing in a namespace a cluster may lack. On update the bundle wins, except for the guide's preserve list ([section 5](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#5-updating-an-existing-extension)); objects a release drops stay on clusters.

## Verify

```bash
yarn install
yarn verify   # ts-check, check-i18n, check-repo, test (vitest), build (same as CI)
```

`yarn check-i18n --fix` adds missing translation keys. Contributor workflow and the maintainer-only release steps: [CONTRIBUTING.md](CONTRIBUTING.md).
