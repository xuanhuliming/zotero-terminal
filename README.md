# Zotero Terminal

一个面向 Zotero 9 的文献感知终端插件。点击 Zotero 顶部固定的“终端”按钮，即可
打开独立的右侧终端工作区和持久 Shell 会话。

## 功能

- 在 Zotero 9 顶部标签工具栏显示固定的“终端”入口
- 不占用右侧侧栏按钮列，避免与其他插件图标重叠
- 终端工作区替换条目详情内容，关闭后恢复条目详情
- 在资料库与 PDF 阅读器标签页之间保持同一个终端会话
- 自动生成当前 PDF 的元数据和全文上下文，供 Claude/Codex 读取
- 持久 Shell 会话，支持保留 `cd` 和环境变量状态
- 命令历史：方向键上/下
- `Ctrl/Cmd + L` 清屏
- 面板按钮支持清屏和重启 Shell
- 插件关闭或面板销毁时自动结束子进程
- Windows、macOS 和 Linux 启动逻辑

## 安装

1. 运行 `./build.sh`，或直接使用 `dist/zotero-terminal-0.5.1.xpi`。
2. 在 Zotero 中打开“工具 → 插件”。
3. 点击齿轮按钮，选择“从文件安装插件”，选择生成的 `.xpi`。
4. 点击 Zotero 窗口顶部、标签列表按钮左侧的“终端”按钮。

## 开发

```sh
chmod +x build.sh
./build.sh
```

插件使用 Zotero 9 内置的 `Subprocess.sys.mjs` 启动 Shell，不需要 Node.js
后台服务。

## 限制

macOS 和 Linux 通过系统 `script` 命令提供 PTY。Windows 当前仍使用标准输入输出
管道。终端会在启动时按照 Zotero 右侧面板的可用空间计算行列数。
