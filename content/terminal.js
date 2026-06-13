/* global ChromeUtils, IOUtils, PathUtils, Zotero */

const XHTML_NS = "http://www.w3.org/1999/xhtml";

var ZoteroTerminal = {
  rootURI: "",
  pluginID: "",
  paneID: "",
  Subprocess: null,
  IOUtils: null,
  PathUtils: null,
  windows: new Map(),
  contextDirectory: "",

  init({ rootURI, pluginID, paneID }) {
    this.rootURI = rootURI;
    this.pluginID = pluginID;
    this.paneID = paneID;
    this.Subprocess = ChromeUtils.importESModule(
      "resource://gre/modules/Subprocess.sys.mjs"
    ).Subprocess;
    // Zotero 9 exposes these as globals but does not ship the corresponding
    // resource://gre/modules/*.sys.mjs module paths.
    this.IOUtils = IOUtils;
    this.PathUtils = PathUtils;
    this.contextDirectory = this.PathUtils.join(
      Zotero.Profile.dir,
      "zotero-terminal-context"
    );
  },

  attachWindow(win) {
    if (this.windows.has(win)) return;

    win.__zoteroTerminalCleanup?.();

    let links = [
      ["zotero-terminal-xterm-stylesheet", "vendor/xterm/xterm.css"],
      ["zotero-terminal-stylesheet", "content/terminal.css"],
    ].map(([id, path]) => {
      let link = win.document.createElement("link");
      link.id = id;
      link.rel = "stylesheet";
      link.href = `${this.rootURI}${path}`;
      win.document.documentElement.append(link);
      return link;
    });

    let state = {
      links,
      workspace: null,
      session: null,
      itemPane: null,
      deck: null,
      isOpen: false,
      notifierID: null,
      contextGeneration: 0,
      toolbarButton: null,
      toolbarClickHandler: null,
      cleanup: null,
    };

    state.toolbarButton = this.createToolbarButton(win);
    state.toolbarClickHandler = () => {
      if (state.isOpen) {
        this.close(win);
      } else {
        this.open(win);
      }
    };
    state.toolbarButton.addEventListener("click", state.toolbarClickHandler);
    state.cleanup = () => {
      state.toolbarButton?.removeEventListener("click", state.toolbarClickHandler);
      state.toolbarButton
        ?.closest(".zotero-terminal-toolbar-container")
        ?.remove();
      state.workspace?.remove();
      if (state.deck) state.deck.hidden = false;
      state.session?.destroy();
    };
    win.__zoteroTerminalCleanup = state.cleanup;
    state.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: (action, type) => {
          if (type !== "tab" || !["select", "load"].includes(action)) return;
          win.setTimeout(() => {
            if (state.isOpen) this.mountForCurrentTab(win, state);
            this.updateDocumentContext(win, state);
          }, 0);
        },
      },
      ["tab"],
      "zotero-terminal"
    );
    this.windows.set(win, state);
    this.updateDocumentContext(win, state);
  },

  async detachWindow(win) {
    let state = this.windows.get(win);
    if (!state) return;

    state.toolbarButton?.removeEventListener("click", state.toolbarClickHandler);
    state.toolbarButton
      ?.closest(".zotero-terminal-toolbar-container")
      ?.remove();
    if (state.notifierID) {
      Zotero.Notifier.unregisterObserver(state.notifierID);
    }
    state.links.forEach(link => link.remove());
    state.workspace?.remove();
    if (state.deck) state.deck.hidden = false;
    await state.session?.destroy();
    if (win.__zoteroTerminalCleanup === state.cleanup) {
      delete win.__zoteroTerminalCleanup;
    }
    this.windows.delete(win);
  },

  open(win) {
    let state = this.windows.get(win);
    if (!state) {
      this.attachWindow(win);
      state = this.windows.get(win);
    }

    let created = false;
    if (!state.workspace?.isConnected) {
      state.workspace = this.createWorkspace(win, state);
      created = true;
    }

    state.isOpen = true;
    if (!this.mountForCurrentTab(win, state)) return;
    state.workspace.hidden = false;
    this.updateButtonState(win, true);
    this.updateDocumentContext(win, state);
    win.setTimeout(() => {
      state.session?.fit();
      if (created) {
        state.session?.start();
      } else {
        state.session?.focus();
      }
    }, 50);
  },

  close(win) {
    let state = this.windows.get(win);
    if (!state?.workspace) return;

    state.isOpen = false;
    state.workspace.hidden = true;
    if (state.deck) state.deck.hidden = false;
    state.itemPane?.removeAttribute("zotero-terminal-open");
    this.updateButtonState(win, false);
  },

  mountForCurrentTab(win, state) {
    let doc = win.document;
    let isLibrary = win.Zotero_Tabs?.selectedType === "library";
    let pane = isLibrary
      ? doc.querySelector("#zotero-item-pane")
      : doc.querySelector("#zotero-context-pane-inner");
    let deck = isLibrary
      ? doc.querySelector("#zotero-item-pane-content")
      : doc.querySelector("#zotero-context-pane-deck");
    if (!pane || !deck) {
      Zotero.debug("Zotero Terminal: target sidebar is not available");
      return false;
    }

    if (state.deck && state.deck !== deck) {
      state.deck.hidden = false;
      state.itemPane?.removeAttribute("zotero-terminal-open");
    }

    state.itemPane = pane;
    state.deck = deck;
    if (state.workspace.parentElement !== pane) {
      pane.insertBefore(state.workspace, deck);
    }
    deck.hidden = true;
    pane.setAttribute("zotero-terminal-open", "true");

    if (isLibrary) {
      pane.collapsed = false;
    } else if (win.ZoteroContextPane) {
      win.ZoteroContextPane.collapsed = false;
    }
    state.workspace.hidden = false;
    win.setTimeout(() => {
      state.session?.scheduleResize(true);
      state.session?.focus();
    }, 80);
    return true;
  },

  async updateDocumentContext(win, state) {
    let generation = ++state.contextGeneration;
    try {
      await this.IOUtils.makeDirectory(this.contextDirectory, {
        ignoreExisting: true,
      });
      let context = await this.getCurrentDocumentContext(win);
      if (generation !== state.contextGeneration) return;
      await this.writeContextFiles(context);
      this.updateContextLabel(state, context);
    } catch (error) {
      Zotero.logError(error);
    }
  },

  async getCurrentDocumentContext(win) {
    let tab = win.Zotero_Tabs?._getTab(win.Zotero_Tabs.selectedID)?.tab;
    let attachment = null;
    if (tab?.data?.itemID) {
      attachment = await Zotero.Items.getAsync(tab.data.itemID);
    } else {
      let selected = win.ZoteroPane?.getSelectedItems?.() || [];
      if (selected.length === 1) {
        let item = selected[0];
        if (item.isAttachment()) {
          attachment = item;
        } else if (item.isRegularItem()) {
          let attachmentIDs = item.getAttachments();
          attachment = attachmentIDs
            .map(id => Zotero.Items.get(id))
            .find(child => child?.attachmentContentType === "application/pdf");
        }
      }
    }

    if (!attachment?.isAttachment()) {
      return {
        active: false,
        title: "未关联文献",
        markdown:
          "# 当前 Zotero 文献\n\n当前没有打开或选中可关联的 PDF 文献。\n",
        text: "",
      };
    }

    let item = attachment.parentItem || attachment;
    let title = item.getField("title") || attachment.getField("title");
    let creators = item
      .getCreators()
      .map(creator => [creator.firstName, creator.lastName].filter(Boolean).join(" "))
      .join(", ");
    let filePath = await attachment.getFilePathAsync();
    let fulltext = await this.getAttachmentFulltext(attachment);
    let metadata = [
      `# 当前 Zotero 文献`,
      "",
      `- 标题：${title || "未知"}`,
      `- 作者：${creators || "未知"}`,
      `- 年份：${item.getField("date") || "未知"}`,
      `- DOI：${item.getField("DOI") || "无"}`,
      `- Zotero 条目 ID：${item.id}`,
      `- PDF 附件 ID：${attachment.id}`,
      `- PDF 路径：${filePath || "不可用"}`,
      "",
      "## 摘要",
      "",
      item.getField("abstractNote") || "无摘要",
      "",
      "## 使用规则",
      "",
      "用户提到“本文”“文章”“当前页面”或要求总结而未另行指定对象时，",
      "均指本文件描述的当前 Zotero 文献。回答前读取 current-article.txt 获取正文。",
      "切换 Zotero PDF 后本文件和正文文件会自动更新，因此每次回答都应重新读取。",
      "",
    ].join("\n");
    return { active: true, title, markdown: metadata, text: fulltext };
  },

  async getAttachmentFulltext(attachment) {
    let cachePath = Zotero.Fulltext.getItemCacheFile(attachment).path;
    if (!(await this.IOUtils.exists(cachePath))) {
      await Zotero.Fulltext.indexItems([attachment.id], {
        complete: true,
        ignoreErrors: true,
      });
    }
    if (!(await this.IOUtils.exists(cachePath))) return "";
    return Zotero.File.getContentsAsync(cachePath);
  },

  async writeContextFiles(context) {
    let instructions = [
      "# Zotero Terminal",
      "",
      "这是一个与 Zotero 当前文献实时关联的终端工作区。",
      "处理用户关于文章、本文、当前页面的请求前，必须先读取：",
      "",
      "- `current-document.md`：当前文献元数据与使用规则",
      "- `current-article.txt`：当前 PDF 提取的全文",
      "",
      "这些文件可能在对话期间因 Zotero 切换文献而改变，每次相关请求都重新读取。",
      "",
    ].join("\n");
    await Zotero.File.putContentsAsync(
      this.PathUtils.join(this.contextDirectory, "CLAUDE.md"),
      instructions
    );
    await Zotero.File.putContentsAsync(
      this.PathUtils.join(this.contextDirectory, "AGENTS.md"),
      instructions
    );
    await Zotero.File.putContentsAsync(
      this.PathUtils.join(this.contextDirectory, "current-document.md"),
      context.markdown
    );
    await Zotero.File.putContentsAsync(
      this.PathUtils.join(this.contextDirectory, "current-article.txt"),
      context.text || "当前 PDF 暂无可用的全文缓存。"
    );
  },

  updateContextLabel(state, context) {
    let subtitle = state.workspace?.querySelector(
      ".zotero-terminal-workspace-subtitle"
    );
    if (subtitle) {
      subtitle.textContent = context.active
        ? `当前文献 · ${context.title}`
        : "Zotero Terminal · 未关联文献";
      subtitle.title = subtitle.textContent;
    }
  },

  updateButtonState(win, selected) {
    let button = this.windows.get(win)?.toolbarButton;
    if (!button) return;
    button.setAttribute("aria-pressed", String(selected));
    button.classList.toggle("zotero-terminal-toolbar-button-active", selected);
    button.title = selected ? "关闭 Zotero Terminal" : "打开 Zotero Terminal";
  },

  createToolbarButton(win) {
    let doc = win.document;
    let toolbar = doc.querySelector("#zotero-tabs-toolbar");
    if (!toolbar) {
      throw new Error("Zotero Terminal: top tabs toolbar is not available");
    }

    doc.querySelector(".zotero-terminal-toolbar-container")?.remove();
    let container = doc.createElementNS(XHTML_NS, "div");
    container.className = "zotero-terminal-toolbar-container";
    let button = doc.createElementNS(XHTML_NS, "button");
    button.id = "zotero-terminal-toolbar-button";
    button.className = "zotero-terminal-toolbar-button";
    button.type = "button";
    button.title = "打开 Zotero Terminal";
    button.setAttribute("aria-label", "打开 Zotero Terminal");
    button.setAttribute("aria-pressed", "false");

    let icon = doc.createElementNS(XHTML_NS, "img");
    icon.className = "zotero-terminal-toolbar-button-icon";
    icon.src = `${this.rootURI}icons/terminal-16.svg`;
    icon.alt = "";
    let label = doc.createElementNS(XHTML_NS, "span");
    label.textContent = "终端";
    button.append(icon, label);
    container.append(button);

    let tabsMenu = toolbar.querySelector("#zotero-tb-tabs-menu");
    toolbar.insertBefore(container, tabsMenu || toolbar.firstChild);
    return button;
  },

  createWorkspace(win, state) {
    let doc = win.document;
    let workspace = this.html(doc, "section", "zotero-terminal-workspace");
    workspace.setAttribute("aria-label", "Zotero Terminal");

    let header = this.html(doc, "header", "zotero-terminal-workspace-header");
    let titleGroup = this.html(
      doc,
      "div",
      "zotero-terminal-workspace-title-group"
    );
    let icon = this.html(doc, "img", "zotero-terminal-workspace-icon");
    icon.src = `${this.rootURI}icons/terminal-20.svg`;
    icon.alt = "";
    let title = this.html(doc, "strong", "zotero-terminal-workspace-title");
    title.textContent = "终端";
    let subtitle = this.html(
      doc,
      "span",
      "zotero-terminal-workspace-subtitle"
    );
    subtitle.textContent = "Zotero Terminal";
    titleGroup.append(icon, title, subtitle);

    let actions = this.html(doc, "div", "zotero-terminal-workspace-actions");
    let clear = this.actionButton(doc, "清空", "清空终端输出");
    let restart = this.actionButton(doc, "重启", "重新启动 Shell");
    let close = this.actionButton(doc, "×", "关闭终端", true);
    actions.append(clear, restart, close);
    header.append(titleGroup, actions);

    let terminalView = this.createTerminal(win);
    workspace.append(header, terminalView.root);

    state.session = new TerminalSession({
      subprocess: this.Subprocess,
      terminal: terminalView.terminal,
      fitAddon: terminalView.fitAddon,
      viewport: terminalView.viewport,
      win,
      status: terminalView.status,
      statusText: terminalView.statusText,
      indicator: terminalView.indicator,
    });

    terminalView.terminal.onData(data => state.session.acceptInput(data));
    terminalView.root.addEventListener("mousedown", () => state.session.focus());
    clear.addEventListener("click", () => state.session.clear());
    restart.addEventListener("click", () => state.session.restart());
    close.addEventListener("click", () => this.close(win));

    return workspace;
  },

  createTerminal(win) {
    let doc = win.document;
    let root = this.html(doc, "div", "zotero-terminal");
    let status = this.html(doc, "div", "zotero-terminal-status");
    let indicator = this.html(doc, "span", "zotero-terminal-indicator");
    let statusText = this.html(doc, "span", "zotero-terminal-status-text");
    statusText.textContent = "正在启动 Shell…";
    status.append(indicator, statusText);

    let viewport = this.html(doc, "div", "zotero-terminal-viewport");
    root.append(status, viewport);

    let terminal = new win.Terminal({
      allowProposedApi: false,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "block",
      fontFamily:
        "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: {
        background: "#17191d",
        foreground: "#e8eaf0",
        cursor: "#73daca",
        selectionBackground: "#394154",
      },
    });
    let fitAddon = new win.FitAddon.FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(viewport);

    return {
      root,
      viewport,
      status,
      indicator,
      statusText,
      terminal,
      fitAddon,
    };
  },

  actionButton(doc, text, title, close = false) {
    let button = this.html(doc, "button", "zotero-terminal-action");
    if (close) button.classList.add("zotero-terminal-close");
    button.type = "button";
    button.textContent = text;
    button.title = title;
    return button;
  },

  html(doc, tag, className) {
    let element = doc.createElementNS(XHTML_NS, tag);
    element.className = className;
    return element;
  },

  async shutdown() {
    await Promise.allSettled(
      [...this.windows.keys()].map(win => this.detachWindow(win))
    );
  },
};

class TerminalSession {
  constructor({
    subprocess,
    terminal,
    fitAddon,
    viewport,
    win,
    status,
    statusText,
    indicator,
  }) {
    this.subprocess = subprocess;
    this.terminal = terminal;
    this.fitAddon = fitAddon;
    this.viewport = viewport;
    this.win = win;
    this.status = status;
    this.statusText = statusText;
    this.indicator = indicator;
    this.process = null;
    this.starting = false;
    this.closed = false;
    this.generation = 0;
    this.ttyPath = null;
    this.ttyProbeBuffer = "";
    this.resizeTimer = null;
    this.lastSize = "";
    this.lastInput = "";
    this.lastInputAt = 0;
    this.resizeObserver = new win.ResizeObserver(() => this.scheduleResize());
    this.resizeObserver.observe(viewport);
  }

  async start() {
    if (this.starting || (this.process && this.process.exitCode === null)) return;
    this.starting = true;
    let generation = ++this.generation;
    this.closed = false;
    this.ttyPath = null;
    this.ttyProbeBuffer = "";
    this.lastSize = "";
    this.setState("starting", "正在启动 Shell…");

    try {
      let launch = await this.getLaunchOptions();
      if (this.closed || generation !== this.generation) return;

      this.process = await this.subprocess.call({
        command: launch.command,
        arguments: launch.arguments,
        environment: {
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
          COLUMNS: String(launch.columns || 80),
          LINES: String(launch.rows || 24),
        },
        environmentAppend: true,
        stderr: "stdout",
        workdir: launch.workdir,
      });

      if (this.closed || generation !== this.generation) {
        await this.process.kill(0);
        return;
      }

      this.setState(
        "running",
        `运行中 · ${launch.pty ? "PTY" : "管道"} · PID ${this.process.pid}`
      );
      this.focus();
      this.starting = false;
      this.readOutput(this.process, generation);
      this.watchExit(this.process, generation);
    } catch (error) {
      this.starting = false;
      Zotero.logError(error);
      this.append(`无法启动 Shell：${this.errorMessage(error)}\n`);
      this.setState("error", "启动失败");
    }
  }

  async getLaunchOptions() {
    let environment = this.subprocess.getEnvironment();
    let workdir =
      ZoteroTerminal.contextDirectory ||
      environment.HOME ||
      environment.USERPROFILE ||
      undefined;

    if (Zotero.isWin) {
      let command =
        environment.ComSpec ||
        environment.COMSPEC ||
        (await this.subprocess.pathSearch("cmd.exe"));
      return {
        command,
        arguments: ["/Q"],
        workdir,
        label: "Command Prompt",
        pty: false,
      };
    }

    let command = environment.SHELL;
    if (!command || !command.startsWith("/")) {
      command = await this.subprocess.pathSearch("sh");
    }

    let name = command.split("/").pop();
    let shellArguments = ["-l", "-i"];
    let columns = Math.max(20, this.terminal.cols || 80);
    let rows = Math.max(10, this.terminal.rows || 24);
    let script = await this.subprocess.pathSearch("script");
    if (script) {
      let shellCommand = [command, ...shellArguments]
        .map(part => `'${part.replace(/'/g, `'\\''`)}'`)
        .join(" ");
      return {
        command: script,
        arguments: [
          "-q",
          "/dev/null",
          "/bin/sh",
          "-c",
          `printf '__ZOTERO_TERMINAL_TTY__=%s\\n' "$(tty)"; ` +
            `stty cols ${columns} rows ${rows}; exec ${shellCommand}`,
        ],
        workdir,
        label: `${name} · login shell`,
        pty: true,
        columns,
        rows,
      };
    }
    return {
      command,
      arguments: shellArguments,
      workdir,
      label: `${name} · login shell`,
      pty: false,
      columns,
      rows,
    };
  }

  async readOutput(process, generation) {
    try {
      while (!this.closed && generation === this.generation) {
        let chunk = await process.stdout.readString();
        if (!chunk) break;
        this.handleOutput(chunk);
      }
    } catch (error) {
      if (!this.closed && generation === this.generation) {
        Zotero.debug(`Zotero Terminal output stream closed: ${error}`);
      }
    }
  }

  async watchExit(process, generation) {
    let { exitCode } = await process.wait();
    if (this.closed || generation !== this.generation) return;

    this.append(`\n[Shell 已退出，代码 ${exitCode}]\n`);
    this.setState(exitCode === 0 ? "stopped" : "error", "Shell 已退出");
  }

  async write(data) {
    if (!data || !this.process || this.process.exitCode !== null) return;
    try {
      await this.process.stdin.write(data);
    } catch (error) {
      this.append(`[无法写入 Shell：${this.errorMessage(error)}]\n`);
    }
  }

  acceptInput(data) {
    let now = this.win.performance.now();
    if (
      data.length === 1 &&
      data === this.lastInput &&
      now - this.lastInputAt < 12
    ) {
      return;
    }
    this.lastInput = data;
    this.lastInputAt = now;
    this.write(data);
  }

  append(text) {
    this.terminal.write(text);
  }

  handleOutput(text) {
    if (this.ttyPath) {
      this.append(text);
      return;
    }

    this.ttyProbeBuffer += text;
    let newline = this.ttyProbeBuffer.indexOf("\n");
    if (newline === -1) return;

    let line = this.ttyProbeBuffer.slice(0, newline).replace(/\r/g, "");
    let rest = this.ttyProbeBuffer.slice(newline + 1);
    this.ttyProbeBuffer = "";
    let match = line.match(/__ZOTERO_TERMINAL_TTY__=(\/dev\/\S+)/);
    if (match) {
      this.ttyPath = match[1];
      this.scheduleResize(true);
    } else {
      rest = `${line}\r\n${rest}`;
    }
    if (rest) this.append(rest);
  }

  clear() {
    this.terminal.clear();
    this.focus();
  }

  focus() {
    this.terminal.focus();
  }

  fit() {
    try {
      this.fitAddon.fit();
    } catch (error) {
      Zotero.debug(`Zotero Terminal failed to fit: ${error}`);
    }
  }

  scheduleResize(immediate = false) {
    this.win.clearTimeout(this.resizeTimer);
    this.resizeTimer = this.win.setTimeout(
      () => this.resize(),
      immediate ? 0 : 80
    );
  }

  async resize() {
    this.fit();
    let columns = Math.max(20, this.terminal.cols || 80);
    let rows = Math.max(10, this.terminal.rows || 24);
    let size = `${columns}x${rows}`;
    if (!this.ttyPath || size === this.lastSize) return;
    this.lastSize = size;

    try {
      let stty = await this.subprocess.pathSearch("stty");
      let deviceArgument = Zotero.isMac ? "-f" : "-F";
      let process = await this.subprocess.call({
        command: stty,
        arguments: [
          deviceArgument,
          this.ttyPath,
          "cols",
          String(columns),
          "rows",
          String(rows),
        ],
        stderr: "stdout",
      });
      await process.wait();
    } catch (error) {
      Zotero.debug(`Zotero Terminal failed to resize PTY: ${error}`);
    }
  }

  async restart() {
    this.append("\n[正在重启 Shell]\n");
    await this.stop();
    await this.start();
  }

  async stop() {
    this.closed = true;
    this.generation++;
    this.win.clearTimeout(this.resizeTimer);

    let process = this.process;
    this.process = null;
    if (!process || process.exitCode !== null) return;

    try {
      await process.stdin.close();
      await process.kill(300);
    } catch (error) {
      Zotero.debug(`Zotero Terminal failed to stop process: ${error}`);
    }
  }

  async destroy() {
    this.resizeObserver.disconnect();
    await this.stop();
    this.terminal.dispose();
  }

  setState(state, label) {
    this.status.dataset.state = state;
    this.statusText.textContent = label;
    this.indicator.title = label;
  }

  errorMessage(error) {
    return error?.message || String(error);
  }
}
