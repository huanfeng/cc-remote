# Android 应用

CC Remote Android 支持 Android 10 及以上。首次打开时，点「添加服务器」，输入与网页版相同的地址和访问令牌。之后可点会话左上角的服务器图标、会话列表顶部的服务器名称或状态页的服务器图标，打开就近的服务器菜单。当前服务器排在首位，其余已访问过的服务器按最近使用顺序排列。点「服务器管理」可添加、编辑或移除服务器。

最近使用的三个服务器工作区会留在内存中。切回来可以接着看原来的页面。退出或系统回收应用后，会从本机恢复会话、状态或设置页的位置，以及已保存的草稿和用量查询条件。页面数据会重新向服务器读取。令牌通过 Android Keystore 加密后保存在设备上。

系统返回键先关闭当前弹窗、菜单或会话侧栏。没有这些界面打开时，返回键将应用移到后台，并保留当前页面。网络重新在线或应用回到前台时，可见工作区会立即重新同步。

在「服务器管理」或首次打开的页面中点「应用设置」，也可以从会话侧栏的「设置」进入「应用设置」。可以切换本机主题、隐藏服务器地址，以及设置自动检查应用更新。开启自动检查时，应用在启动或回到前台时检查，成功检查后至少间隔 24 小时。也可随时手动检查。

点「下载更新」后，在应用前台完成下载与校验时会打开系统安装器。未授予安装来源权限时会尝试打开系统下载列表，也可点「授权安装」进入 Android 设置。APK 位于 `Downloads/CC-Remote`，部分设备需要手动在文件管理器中进入该目录。系统会要求确认安装。

开发需要 JDK 21、Android SDK/NDK 与 Rust 的 `aarch64-linux-android` 和 `x86_64-linux-android` 目标。设置 `ANDROID_HOME` 和 `NDK_HOME` 后执行：

```sh
pnpm --dir web install --frozen-lockfile
pnpm --dir mobile install --frozen-lockfile
pnpm --dir mobile android:build --debug --target aarch64
```

从 `mobile/src-tauri/gen/android/app/build/outputs/apk` 取调试 APK。正式侧载版本由 GitHub Release 构建，需要设置变量 `ANDROID_RELEASE_ENABLED=true` 和 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 四个仓库 Secrets。流水线用同一个 RSA 或 EC 密钥签署 APK 和 `android-latest.json`。客户端用当前安装包的证书验证更新清单签名，并核对 APK 摘要、应用 ID、版本号与签名证书。覆盖升级后保留应用数据。

本地 Gradle 从 `mobile/src-tauri/gen/android/key.properties` 读取 `storeFile`、`storeType`、`storePassword`、`keyAlias`、`keyPassword`，供 `debug` 和 `release` 共用。Windows 路径可用正斜线。配置文件及密钥保存在本机。要让 CI 产物覆盖本地签名版本，CI Secrets 需使用同一签名证书对应的密钥。

发布前用正式签名的 N 和 N+1 检查覆盖升级。分别在允许及拒绝来源安装的设备上验证系统安装器、下载目录回退和取消后重试。用三个服务器覆盖连续切换和重启恢复，至少包含一个旧版服务器。
