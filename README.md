# dsh-ptc-payload

A small plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) that gives the
PTC `run_code` tool a `payload` argument and line-accurate syntax diagnostics.

**Why:** in PTC mode every tool runs inside a program, so writing a document means embedding
its text in that program. A Markdown file contains backticks, a template contains `${`, a
Windows path contains `\U` - each one can end a JavaScript string literal early. In 9,232
recorded `run_code` calls, 98 failed with a syntax error, and 72 of those failures pointed at a
line containing a backtick.

This plugin moves long text out of the program source and into a JSON argument, where it needs
no escaping at all.

## What it does

1. Adds an optional `payload` parameter to `run_code`.
   The program reads the text as `__payload`; the wrapper prepends
   `const __payload = <JSON string>;` before execution.
2. Rewrites the call before the runtime sees it, and removes `payload` from the arguments.
3. Enriches compile failures with the failing program line and a hint, through a
   `tools/post-execute` hook so the text reaches the model instead of only the log.
4. Adds a short prompt section explaining when to use `payload`.

```js
run_code({
  description: "Write the deployment guide",
  payload: "# Guide\n\nCall `initGeetest4` and read ${captchaId}.\n",
  code: "await tools.write({ file_path: 'guide.md', content: __payload })",
})
```

## Requirements

- DeepSeek Harness `0.2.2-rc.1` (the wrapper extends the exported `PtcExecutor`).
- Node.js 22.13 or newer (uses `module.stripTypeScriptTypes` for diagnostics).

The wrapper resolves the host's own `@deepseek-ai/dsh-tool-executor-ptc` from the running
installation (`require` anchored at `process.argv[1]`), so it ships no copy of the tool stack and
cannot drift from the DSH version that loads it. A profile-local copy of that package would miss
its peer packages; do not add it as a runtime dependency.

## Install

`cordis.patch.yml` ships inside the package and is declared as a bundle patch, so a
plugin-manager install is self-applying:

1. Open the Web plugin page and install the git address of this repository (pin the tag when you
   want a specific release: `github:<you>/dsh-ptc-payload#v0.1.1`).
2. Restart `dsh web`.

The manager adds the package to `dsh.profile.bundles` and applies its patch, which repoints the
`ptc` preset's executor row at this package. No YAML editing.

Verify with `dsh --profile web --dump-config`: under `preset-ptc`, the `tool-executor-ptc` entry
should read `dsh-ptc-payload`.

### Command line instead

`dsh plugin --profile web add ...` forwards straight to pnpm and does not register bundles, so do
one of these:

- add `"dsh-ptc-payload"` to `dsh.profile.bundles` in `~/.dsh/profiles/web/package.json`; or
- keep it a plain dependency and repoint the row yourself in
  `~/.dsh/profiles/web/cordis.patch.yml` (bundles are applied in order; later wins):

```yaml
- id: preset-ptc
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    plugins:
      - id: tool-executor-ptc
        name: 'dsh-ptc-payload'
```

Only one tool executor may be registered per scope, so the wrapper replaces the built-in row
instead of sitting beside it. The preset keeps its other rows; this patch merges by id.

### Uninstall

Remove the snippet above and restart. The built-in executor comes back; no data changes.

## Behaviour notes

- Calls without `payload` are passed through untouched.
- With `payload`, the stored `tool/call` event shows the rewritten program (the one that ran),
  which is what the session replays.
- Syntax diagnostics are best-effort: they are attached only when re-parsing reproduces the
  exact parser message the runtime reported.
- Line numbers refer to the program body, not to the prepended `__payload` line.

## What counts as a syntax failure

`Expected ...`, `Unterminated template`, `Expression expected`, unicode escape errors, and the
strip-only TypeScript restrictions (`enum`, `namespace`, parameter properties, top-level
`import`/`export`).

## Development

```bash
npm install
npm test
```

The unit suite covers rewriting, escaping fidelity, schema projection, line mapping, and the
executor wrapper against the real `CodeRunFailedError`.

End-to-end check against a live model (uses `DEEPSEEK_API_KEY` from the DSH credential store):

```bash
dsh --profile headless --patch test/integration/headless-ptc.overlay.yml --approval-policy never -
```

The overlay disables the native and stock PTC executors and mounts this checkout through a
`file://` URL.

## 中文说明

这个插件解决 PTC 模式下 `run_code` 的经典翻车：把整篇文档塞进模板字符串，正文里的反引号、
`${`、Windows 路径的 `\U` 直接把程序源码打断，模型只能拿到一句没有行号的 `Expected ...`。

装上以后：

- `run_code` 多一个 `payload` 参数，正文作为数据传入，程序里用 `__payload` 读取，**不需要任何转义**；
- 真出现语法错误时，报错会带上出错行号和那一行原文，模型改一行就行，不用整段重发；
- 不传 `payload` 的调用完全不受影响。

安装：包内自带 `cordis.patch.yml` 并声明了 bundle，所以从 Web 插件页用 GitHub 地址装完后重启
`dsh web` 就生效，管理器会自动把包加进 `dsh.profile.bundles` 并应用 patch，**不需要手改 YAML**。
如果走命令行 `dsh plugin add`（只是 pnpm 转发，不注册 bundle），需要手动把包名加进
`dsh.profile.bundles`，或按上面的 YAML 手动指定。卸载：从插件页移除，或删掉对应条目。
