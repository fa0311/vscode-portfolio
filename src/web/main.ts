/**
 * Browser bootstrap: reads the desired workspace from the URL and boots the
 * VS Code workbench with the memfs extension as an additional builtin.
 * Everything is resolved against document.baseURI, so the site works from
 * any origin or base path.
 */
import { create, URI, type IWorkspace, type IWorkspaceProvider } from "vscode-web/workbench";
import extensionManifest from "../../extensions/portfolio/package.json" with { type: "json" };

const DEFAULT_FOLDER = "memfs:/portfolio";

class WorkspaceProvider implements IWorkspaceProvider {
  static fromLocation(): WorkspaceProvider {
    const params = new URLSearchParams(location.search);
    if (params.has("ew")) {
      return new WorkspaceProvider(undefined);
    }
    const folder = params.get("folder");
    if (folder) {
      return new WorkspaceProvider({ folderUri: URI.parse(folder) });
    }
    const workspace = params.get("workspace");
    if (workspace) {
      return new WorkspaceProvider({ workspaceUri: URI.parse(workspace) });
    }
    return new WorkspaceProvider({ folderUri: URI.parse(DEFAULT_FOLDER) });
  }

  readonly trusted = true;

  private constructor(readonly workspace: IWorkspace) {}

  async open(workspace: IWorkspace, options?: { reuse?: boolean }): Promise<boolean> {
    const target = new URL(location.pathname, location.href);
    if (!workspace) {
      target.searchParams.set("ew", "true");
    } else if ("folderUri" in workspace) {
      target.searchParams.set("folder", URI.revive(workspace.folderUri).toString(true));
    } else {
      target.searchParams.set("workspace", URI.revive(workspace.workspaceUri).toString(true));
    }
    if (options?.reuse) {
      location.href = target.href;
      return true;
    }
    return window.open(target.href) !== null;
  }
}

const extensionUrl = new URL("./extensions/portfolio", document.baseURI);

// The workbench reads the extension manifest by fetching <extension>/package.json,
// and that file name is not ours to choose. Some shared hosts answer 403 for any
// URL ending in package.json (a blanket rule against leaking project files), which
// leaves the extension unloaded and the memfs workspace without a provider. So the
// manifest ships inside this bundle and is answered here, never over the network.
const extensionManifestUrl = new URL("./extensions/portfolio/package.json", document.baseURI).href;
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === extensionManifestUrl) {
    return Promise.resolve(Response.json(extensionManifest));
  }
  return nativeFetch(input, init);
};
const vscodeBaseUrl = new URL("./vscode-dist", document.baseURI).href;

create(document.body, {
  workspaceProvider: WorkspaceProvider.fromLocation(),
  // The portfolio extension opens README.md itself once it has seeded the
  // workspace. Opening it here via defaultLayout would deadlock on first
  // visit: editor restore waits for the memfs provider, which only registers
  // after startup finishes.
  configurationDefaults: {
    "workbench.startupEditor": "none",
    // Follow the OS colour scheme, and keep following it when it changes.
    "window.autoDetectColorScheme": true,
    "workbench.preferredLightColorTheme": "Default Light Modern",
    "workbench.preferredDarkColorTheme": "Default Dark Modern",
    // Long lines scroll instead of wrapping. Markdown needs a
    // language-scoped setting on top; the extension applies it at startup.
    "editor.wordWrap": "off",
  },
  additionalBuiltinExtensions: [
    {
      scheme: extensionUrl.protocol.replace(/:$/, ""),
      authority: extensionUrl.host,
      path: extensionUrl.pathname,
    },
  ],
  productConfiguration: {
    nameShort: "ふぁ | Portfolio",
    nameLong: "ふぁ — Portfolio",
    // Serve the extension-host iframe from our own origin instead of the
    // default vscode-cdn.net template. Webviews (markdown preview etc.) are
    // NOT overridden: their bootstrap requires a per-webview subdomain
    // (sha-256 origin check), which only the official wildcard CDN provides.
    webEndpointUrlTemplate: vscodeBaseUrl,
    // The Microsoft marketplace may not be used outside official products;
    // Open VSX is the compliant gallery for self-hosted builds.
    extensionsGallery: {
      serviceUrl: "https://open-vsx.org/vscode/gallery",
      itemUrl: "https://open-vsx.org/vscode/item",
      resourceUrlTemplate: "https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}",
    },
  },
});
