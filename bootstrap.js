/* global ChromeUtils, IOUtils, PathUtils, Services, Zotero */

var ZoteroTerminal;

const PLUGIN_ID = "zotero-terminal@lm.dev";
const PANE_ID = "zotero-terminal";

function install() {}

async function startup({ rootURI }) {
  await Zotero.initializationPromise;

  let context = {
    ChromeUtils,
    IOUtils,
    PathUtils,
    Services,
    Zotero,
  };
  Services.scriptloader.loadSubScript(`${rootURI}content/terminal.js`, context);
  ZoteroTerminal = context.ZoteroTerminal;
  ZoteroTerminal.init({ rootURI, pluginID: PLUGIN_ID, paneID: PANE_ID });

  for (let win of Zotero.getMainWindows()) {
    onMainWindowLoad({ window: win });
  }
}

async function onMainWindowLoad({ window }) {
  window.MozXULElement.insertFTLIfNeeded("zotero-terminal.ftl");
  if (!window.Terminal) {
    Services.scriptloader.loadSubScript(
      `${ZoteroTerminal.rootURI}vendor/xterm/xterm.js`,
      window
    );
  }
  if (!window.FitAddon) {
    Services.scriptloader.loadSubScript(
      `${ZoteroTerminal.rootURI}vendor/xterm-addon-fit/addon-fit.js`,
      window
    );
  }
  ZoteroTerminal?.attachWindow(window);
}

async function onMainWindowUnload({ window }) {
  window.document
    .querySelector('link[rel="localization"][href="zotero-terminal.ftl"]')
    ?.remove();
  await ZoteroTerminal?.detachWindow(window);
}

async function shutdown() {
  await ZoteroTerminal?.shutdown();
  ZoteroTerminal = undefined;
}

function uninstall() {}
