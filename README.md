# TabNest

TabNest 是适用于 Chrome 和 Microsoft Edge 桌面版的标签组资料库。你可以在侧边栏保存、休眠和恢复标签，也可以用自己的 WebDAV 服务在设备间加密同步。

## 构建与试用

需要 Node.js 24，以及 `zip` 和 `unzip`。

```sh
npm --prefix extension ci
sh deploy/package-release.sh webstore
```

在浏览器打开 `chrome://extensions` 或 `edge://extensions`，启用开发者模式，加载 `extension/dist-webstore`。点击工具栏里的 TabNest，阅读本机资料处理说明，再选择是否导入。跨设备同步可在「数据同步」里启用。

商店构建的 ZIP 输出到 `release/`。普通开发构建和历史服务端代码位于 `extension/`、`server/` 和 `deploy/`。

```sh
node --test extension/scripts/*.test.mts
```

- [隐私政策](PRIVACY.md)
- [问题反馈](https://github.com/EdikKing/tabnest/issues)
