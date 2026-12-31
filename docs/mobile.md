# Android 应用

CC Remote Android 支持 Android 10 及以上。首次打开时，点「添加宿主」，输入与网页版相同的地址和访问令牌。之后可点会话左上角的宿主图标、会话列表顶部的宿主名称或状态页的宿主图标，打开就近的宿主菜单。当前宿主排在首位，其余已访问过的宿主按最近使用顺序排列。点「宿主管理」可添加、编辑或移除宿主。

最近使用的三个宿主工作区会留在内存中。切回来可以接着看原来的页面。退出或系统回收应用后，会从本机恢复会话、状态或设置页的位置，以及已保存的草稿和用量查询条件。页面数据会重新向宿主读取。令牌通过 Android Keystore 加密后保存在设备上。

系统返回键先关闭当前弹窗、菜单或会话侧栏。没有这些界面打开时，返回键将应用移到后台，并保留当前页面。网络重新在线或应用回到前台时，可见工作区会立即重新同步。

在「宿主管理」或首次打开的页面中点「应用设置」，也可以从会话侧栏的「设置」进入「应用设置」。可以切换本机主题、隐藏宿主地址，以及设置自动检查应用更新。开启自动检查时，应用在启动或回到前台时检查，成功检查后至少间隔 24 小时。也可随时手动检查。

点「下载更新」后，在应用前台完成下载与校验时会打开系统安装器。未授予安装来源权限时会尝试打开系统下载列表，也可点「授权安装」进入 Android 设置。APK 位于 `Downloads/CC-Remote`，部分设备需要手动在文件管理器中进入该目录。系统会要求确认安装。

在文件栏、文件查看器中点下载，文件由应用直接保存到手机，不会跳转到浏览器。默认保存到 `Download/CC-Remote`；在「下载管理」中点「选择目录」指定一次后，以后都直接保存到该目录（Android 不允许选择存储根目录和 `Download` 根目录，可选择其中的子目录）。同名文件自动加编号，不会覆盖。

「下载管理」从文件栏右上角的下载图标或「应用设置」进入，可查看进度、取消、用手机上的其它应用打开、分享和重新下载。连接中断时自动从断点继续；下载链接失效后点「重新下载」会向宿主重新申请。下载期间显示系统通知，应用在后台也会继续。应用被关闭时未完成的下载记为失败，不保留残缺文件。移除记录不会删除已保存的文件。

开发需要 JDK 21、Android SDK/NDK 与 Rust 的 `aarch64-linux-android` 和 `x86_64-linux-android` 目标。设置 `ANDROID_HOME` 和 `NDK_HOME` 后执行：

```sh
pnpm --dir web install --frozen-lockfile
pnpm --dir mobile install --frozen-lockfile
pnpm --dir mobile android:build --debug --target aarch64
```

从 `mobile/src-tauri/gen/android/app/build/outputs/apk` 取调试 APK。正式侧载版本由 GitHub Release 构建，需要设置变量 `ANDROID_RELEASE_ENABLED=true` 和 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 四个仓库 Secrets。流水线用同一个 RSA 或 EC 密钥签署 APK 和 `android-latest.json`。客户端用当前安装包的证书验证更新清单签名，并核对 APK 摘要、应用 ID、版本号与签名证书。覆盖升级后保留应用数据。

本地 Gradle 从 `mobile/src-tauri/gen/android/key.properties` 读取 `storeFile`、`storeType`、`storePassword`、`keyAlias`、`keyPassword`，供 `debug` 和 `release` 共用。Windows 路径可用正斜线。配置文件及密钥保存在本机。要让 CI 产物覆盖本地签名版本，CI Secrets 需使用同一签名证书对应的密钥。

发布前用正式签名的 N 和 N+1 检查覆盖升级。分别在允许及拒绝来源安装的设备上验证系统安装器、下载目录回退和取消后重试。用三个宿主覆盖连续切换和重启恢复，至少包含一个旧版宿主。
