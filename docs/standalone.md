# 独立网页前端

每台宿主都自带网页。部署了多台宿主时，也可以用一个单独部署的静态前端连接它们：点侧栏顶部的宿主名称可切换、添加、编辑或移除宿主，并显示各宿主是否在线、有几个会话在执行或等待操作。

每个标签页在地址里记住自己的宿主（`?host=…`），刷新后仍是同一台；可以在几个标签页里分别打开不同的宿主，在宿主列表里按住 Ctrl（或 ⌘）点击、或长按，即可在新标签页打开。不带该参数打开的页面使用最近一次切换到的宿主。

使用前需要满足三个条件：

1. 前端部署在一个 **HTTPS** 网站上（见[部署](#部署)）。
2. 每台宿主都通过 **HTTPS** 访问（见[必须使用 HTTPS](#必须使用-https)）。
3. 每台宿主都**允许**这个前端的来源（见[允许前端访问宿主](#允许前端访问宿主)）。

## 部署

| 方式 | 地址 | 适合 |
| --- | --- | --- |
| [公共实例（GitHub Pages）](#公共实例github-pages) | `https://huanfeng.github.io/cc-remote/` | 直接用，不想自己部署 |
| [Vercel](#vercel) | 你的 `*.vercel.app` 或自定义域名 | 想用自己的域名 |
| [Cloudflare Pages](#cloudflare-pages) | 你的 `*.pages.dev` 或自定义域名 | 想用自己的域名 |
| [任意静态网站](#任意静态网站) | 自定 | 已有 Nginx / Caddy 等 |

前端是纯静态文件，所有数据（宿主列表、令牌、草稿）只保存在你自己浏览器的本地存储里，不经过部署它的网站。可以放在子路径下。

### 公共实例（GitHub Pages）

每次发布正式版时，CI 会自动把前端发布到 <https://huanfeng.github.io/cc-remote/>。宿主上允许这个来源即可使用：

```sh
cc-remote service config --allow-origin https://huanfeng.github.io
```

项目介绍与安装指引位于 <https://huanfeng.github.io/cc-remote/about/>，英文版为 `/about/en/`。宣传页不读取宿主列表或令牌；根路径继续提供网页客户端，已有连接与浏览器存储不迁移。

Pages 构建在独立前端完成后运行 `node scripts/build-site.mjs`，只向构建产物添加 `about/`。本地预览也可运行此命令；不修改宿主内嵌网页、客户端前端或独立网页 Release ZIP。

需要了解的两点：

- **同源范围**：`huanfeng.github.io` 下的所有页面（该账号其它仓库的 Pages）与本前端同源，理论上可以读取它的本地存储，也就能读到保存的令牌；宿主允许这个来源后，这些页面也能调用宿主 API。介意的话请部署到自己的域名。
- **响应头**：GitHub Pages 不能自定义响应头，无法设置 `frame-ancestors`（防止被嵌入其它网页）。Vercel 和 Cloudflare Pages 可以，见下文。

在自己的 fork 上启用同样的自动发布：仓库 Settings → Pages → Source 选「GitHub Actions」；再到 Settings → Environments → `github-pages` → Deployment branches and tags，添加标签规则 `v*`（发版工作流在标签上运行，默认规则只允许默认分支）。之后每个正式版都会自动发布，也可以在 Actions 里手动运行「Pages」工作流。

### Vercel

1. 在 Vercel 导入这个仓库（或你的 fork），**Root Directory** 选 `web`。
2. 其它设置保持默认即可：`web/vercel.json` 已经写好安装命令、构建命令（`pnpm run build:standalone`）、输出目录（`dist-standalone`）和安全响应头。
3. 部署完成后，把得到的地址（如 `https://ccr-yourname.vercel.app`，或绑定的自定义域名）加入各宿主允许的来源（见[允许前端访问宿主](#允许前端访问宿主)）。

`vercel.json` 用 `corepack pnpm` 安装 `web/package.json` 里 `packageManager` 指定的 pnpm 版本，Node 版本请保持 22（项目设置 → Build and Deployment → Node.js Version）。

### Cloudflare Pages

**用 Git 构建**：Workers & Pages → Create → Pages → Connect to Git，选择仓库后：

| 设置 | 值 |
| --- | --- |
| Root directory | `web` |
| Build command | `corepack pnpm install --frozen-lockfile && corepack pnpm run build:standalone` |
| Build output directory | `dist-standalone` |
| 环境变量 | `NODE_VERSION=22`、`SKIP_DEPENDENCY_INSTALL=1`、`COREPACK_ENABLE_DOWNLOAD_PROMPT=0` |

`SKIP_DEPENDENCY_INSTALL=1` 让 Cloudflare 跳过它自己的依赖安装（它自带的 pnpm 版本可能与锁文件不符），改由构建命令安装。

**直接上传**：从 Release 下载 `cc-remote_<版本>_web.zip` 并解压，用 `npx wrangler pages deploy <解压目录> --project-name cc-remote` 上传，或在控制台拖入。

两种方式产物里都带有 `_headers` 文件，Cloudflare 会据此加上安全响应头。

### 任意静态网站

从 Release 下载 `cc-remote_<版本>_web.zip`，解压到 Nginx、Caddy 等静态网站即可，子路径也可以；也可以在源码中运行 `pnpm run build:standalone`（产物在 `web/dist-standalone`）。请只通过 HTTPS 提供，并加上响应头 `Content-Security-Policy: frame-ancestors 'none'` 和 `X-Content-Type-Options: nosniff`（页面自带的 CSP 无法设置 `frame-ancestors`）。

## 必须使用 HTTPS

浏览器不允许 HTTPS 页面访问 `http://` 的地址（混合内容），所以：

- **前端**必须通过 HTTPS 提供。前端通过明文 HTTP 打开时，页面会显示警告：它的本地存储里保存着所有宿主的令牌。
- **宿主**也必须通过 HTTPS 访问，例如放在 HTTPS 反向代理（Caddy、nginx）、Cloudflare Tunnel 后面，或由内网穿透工具提供 TLS。唯一的例外是本机地址 `localhost` / `127.0.0.1`。

CC Remote 本身只提供 HTTP，不处理证书。内网穿透出来的地址如果是 `http://公网IP:端口`，独立前端无法使用；需要换成「域名 + 证书」的形式，例如用 DDNS 域名加通配符证书得到 `https://home.example.com:45678`，端口变化也没关系。

宿主在局域网地址、前端在公网时，宿主会回应 Chrome 的私有网络访问预检；较新的浏览器还可能弹出「访问本地网络」的授权提示，允许即可。

## 允许前端访问宿主

来源只写协议、域名和端口，不带路径（GitHub Pages 的子路径 `/cc-remote/` 不要写）：

```sh
cc-remote service config --allow-origin https://ccr.example.com   # 后台服务：保存到 service.json，立即生效，无需重启
cc-remote --allow-origin https://ccr.example.com                  # 前台运行的宿主：启动参数
```

- `service config --allow-origin` **整体替换**允许的列表：有多个前端时用逗号一起列出（`--allow-origin https://a.example,https://b.example`），`--allow-origin ""` 清空。不带参数运行 `cc-remote service config` 可查看当前列表。
- 前端的登录页会显示这条命令（带本页的来源），点击即可复制。
- 环境变量 `CC_REMOTE_ALLOW_ORIGINS`（逗号分隔）仍然有效，与上面的设置合并；用 `service config --env` 修改它需要重启宿主才生效。
- 未列入的网站即使拿到令牌也无法在浏览器里调用 API（跨站请求返回 403，预检不放行）。宿主自带的网页不受此设置影响。

## 添加宿主

打开前端，首页是介绍和使用步骤。第一次使用时先阅读安全须知并勾选「我已了解」（每个浏览器、每个前端地址确认一次）：令牌等同于宿主电脑的控制权，而独立前端的代码由部署者决定，别人部署的副本可能被改成记录你输入的令牌，所以请只使用官方实例或自己部署的版本；不是官方地址时页面会明确提示。之后点「添加宿主」，选择连接方式，填写地址和该宿主的访问令牌：

| 连接方式 | 填写 | 适合 |
| --- | --- | --- |
| 直连 | 宿主地址，如 `https://ccr.example.com` | 地址固定 |
| 文本地址 | 一个以纯文本返回宿主地址的 URL | STUN 等端口会变化的穿透 |

使用文本地址时，前端保存的是**入口地址**，并记住解析出来的宿主地址。宿主连不上时，前端会从入口重新获取地址；地址变了就自动切换过去并重新连接（同一宿主最多每分钟重试一次）。

### 文本地址

前端请求这个 URL，取响应正文的第一个词作为宿主地址，必须以 `https://` 开头（本机地址可以用 `http://`）。例如正文是：

```text
https://home.example.com:45678
```

这个 URL 同样必须带 `Access-Control-Allow-Origin` 响应头。可以用来提供它的服务：

- **GitHub 仓库或 Gist 的 raw 文件**：`raw.githubusercontent.com` 和 `gist.githubusercontent.com` 默认带 `Access-Control-Allow-Origin: *`。注意它们有几分钟的缓存，端口刚变时可能还拿到旧地址，稍后会再取。
- **Cloudflare Worker**：见下面的示例，可以由穿透工具在端口变化时调用接口更新。
- **自己的反向代理**：提供一个静态文件，并加上 CORS 响应头。

### 安全：入口决定令牌发往哪里

访问令牌会发给入口解析出的地址，所以入口服务和你的宿主同样重要：谁能改动入口，谁就能把前端引向自己的服务器，进而拿到令牌。

- 添加后，可以在宿主列表里看到解析出的地址，请确认它确实是你的宿主。
- 之后自动切换**只接受端口变化**：协议或主机名变了，前端不会自动跟随，而是提示你重新添加该宿主来确认新地址。
- 入口请只用你自己控制的服务。公开的 Gist、raw 文件只适合放地址，不要让别人有改动权限。
- 解析入口时不会携带令牌和 Cookie。

### 示例：Cloudflare Worker

一个 Worker 提供文本地址（`GET /`），穿透工具在端口变化时用 `POST /` 更新。需要绑定一个 KV 命名空间 `ADDR`，并设置密钥 `UPDATE_TOKEN`：

```js
export default {
  async fetch(request, env) {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    if (request.method === 'POST') {
      // 例：curl -X POST -H "Authorization: Bearer $UPDATE_TOKEN" -d https://home.example.com:45678 https://addr.example.workers.dev/
      if (request.headers.get('Authorization') !== `Bearer ${env.UPDATE_TOKEN}`) return new Response('forbidden', { status: 403 });
      const address = (await request.text()).trim();
      if (!/^https:\/\/[^\s/]+$/.test(address)) return new Response('bad address', { status: 400 });
      await env.ADDR.put('host', address);
      return new Response('ok');
    }
    const address = await env.ADDR.get('host');
    if (!address) return new Response('not set', { status: 404, headers: cors });
    return new Response(address, { headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8' } });
  },
};
```

前端里选「文本地址」填 `https://addr.example.workers.dev/`。`Access-Control-Allow-Origin` 也可以写成你的前端来源，不用 `*`。

## 编辑宿主

宿主列表里每台宿主旁有编辑按钮，可以修改在此页面显示的名称、颜色和图标、连接方式、地址（或入口）和令牌：

- 令牌留空表示保留原来的令牌。
- 名称、颜色和图标只保存在这个浏览器，覆盖宿主自己的设置（见[主机名称、颜色与图标](configuration.md#主机名称颜色与图标)），便于区分同名的机器；名称留空、颜色和图标选「宿主」则使用宿主自己的设置。「随机」从调色板里挑一个其它宿主没有用的颜色。只改名称、颜色、图标或其他地址时不需要连接宿主，宿主离线也能保存。
- 宿主列表、侧栏和标签页都显示各宿主的图标。
- 改了地址、入口或令牌时，保存前会用新的设置连接一次，连不上不会保存；地址或入口与列表里另一台宿主相同时也不会保存。
- 编辑的是当前宿主时，保存后页面重新加载并连到新地址；其它宿主只更新记录。

## 多个地址：家里、VPN、隧道，按顺序用第一个能连上的

一台宿主可以有多个地址，例如家里的内网、公司的内网、VPN 里的地址、公网隧道。添加或编辑宿主时，表单里先填访问令牌，再在「宿主地址」列表里填地址：**所有地址平级**，每个地址可以起一个名字（「家里」「VPN」），用上下箭头排出优先级，点「添加地址」增加；只有一个地址就只填一行，不受影响。宿主在本页面中是以其中第一个保留（或原有）的地址为标识的，调整顺序或删除别的地址不会让它变成另一台宿主。

旧版本填的「内网地址」会自动变成排在主地址前面的一个地址，行为不变。

**每个地址都可以选择「直连」或「文本地址」**：每一行有一个下拉框，选「文本地址」时填的是返回地址的 URL（用法同上面的文本地址）。保存时会获取一次地址并记住；该地址连不上时，前端会再向它的入口取一次，端口变了就自动更新并重新连接（每个地址最多每分钟一次，只跟随端口变化，主机名或协议变了需要重新添加）。没有改动过的文本地址保存时不会重新获取，离开家时入口连不上也不影响保存。

### 导入导出格式

导出的 JSON（或 `cc-remote#` 文本）里，顶层 `via`/`url` 是宿主的标识地址；`addrs` 按优先级列出所有地址，标识地址写成 `{"main": true}`（它的内容在顶层）。其他地址：

```json
{ "type": "cc-remote-host", "version": 1, "via": "direct", "url": "https://tunnel.example.com",
  "lan": "https://vpn.example.com",
  "addrs": [
    { "url": "https://example.com/home.txt", "via": "text", "label": "家里" },
    { "main": true },
    { "url": "https://vpn.example.com", "label": "VPN" }
  ] }
```

- 直连地址：`url` 就是地址，`via` 省略或写 `"direct"`。
- 文本地址：`via` 为 `"text"`，`url` 写**入口 URL**（与顶层 `via: "text"` 时 `url` 是入口一致）；导入后在保存时才会取到真正的地址。
- `lan` 仍然导出，给只认一个内网地址的旧版本使用，取第一个非主的**直连**地址。旧版本导入带 `via: "text"` 的条目会把入口 URL 当成直连地址，该地址探测不通，其余地址不受影响。
- 格式版本仍是 1：旧文件照常导入，没有 `via` 的地址按直连处理。

### 怎么选地址

前端按你排的顺序使用第一个能连上的地址，并遵循几条让它在 VPN 这类不稳定的网络里保持稳定的规则：

- **能用就不换**：正在用的地址能连上，就不会为了一个更靠前、刚刚恢复的地址切换。
- **离开要有凭据**：一次请求失败不算断线。当前地址没有应答时会立刻再问一次，连续两次没有应答才认为它断了，然后换到排在最前面、能连上的地址。VPN 瞬间抖一下不会引起切换。
- **回去要稳定**：更靠前的地址要连续三次探测都有应答（间隔几秒）才会切回去；在输入时不会打断，而是提示「刷新」，输入框清空后自动切换。
- **抖动自动降频**：10 分钟内来回切换达到 3 次后，再往更靠前的地址切换要等更久（2 分钟起，每多切一次翻倍，最长 30 分钟）。因为地址断了而必须离开时不受这个限制。
- **探测频率**：当前地址每 30 秒探测一次，其他地址每 90 秒一次；页面打开、切回前台、网络变化（切换 WiFi、断网重连）时立即探测所有地址。

在「设置 → 概览与更新 → 连接地址」里能看到每个地址是否可用、延迟、哪个在使用中，也可以点「立即检测」。

### 在本设备上手动固定地址

连接地址里每个地址右侧有一个固定按钮，可以在**本设备**上固定使用某个地址（比如到了某个 WiFi 就固定用那里的 IP）：

- **优先使用**：先用它；它连不上时仍会回退到其他地址。
- **强制使用**：只用它，不回退；连不上就显示连接失败。
- 有效期：1 小时、直到网络变化（切换 WiFi、断网重连、网络类型变化时失效；应用没在运行时发生的变化感知不到）、一直，直到点「恢复自动选择」。

固定只保存在当前设备，不影响其他设备，也不会改动宿主上的任何设置。

### 令牌安全：先让宿主证明自己，再发令牌

多个地址意味着页面会向每个候选地址发探测，换了网络后，同一个私有 IP 上可能是别人的设备。所以：

- **探测不带令牌**。页面向地址发一个随机数（`GET /api/hello?nonce=…&scope=network`），宿主回 `HMAC-SHA256(令牌, 随机数)`，页面用保存的令牌校验。持有令牌的才是你的宿主；别人的设备算不出这个值，页面也就不会把令牌发给它。
- **`https://` 地址**同时由证书保证，不是你的宿主的设备拿不到该域名的证书，TLS 握手就失败。
- **`http://` 地址**（桌面端和手机端可用；浏览器里的 HTTPS 页面无法访问 http 地址）：只有通过上面的证明才会发令牌，并且**要求宿主升级到支持该证明的版本**。旧版宿主无法证明自己，页面不会向它的 http 地址发送令牌，会提示升级宿主（`cc-remote update`）或改用 https 地址。本机地址（`localhost`/`127.0.0.1`）和 https 地址不受影响。
- 证明验证通过后，令牌仍然以明文在 http 上传输，同一网络里的人能抓到；也防不住「中间人把挑战转给真宿主」，这只有 TLS 能防。所以明文 http 的警告横幅仍然会显示，建议用 VPN 或 HTTPS。

### 其他

- 走哪个地址会显示在侧栏宿主名旁（悬停可看到实际地址）；有多个地址的宿主，宿主列表里当前一行显示「地址 · 名称」。
- 浏览器里的 HTTPS 页面只能用 `https://` 的地址，地址需要是「域名 + 证书」，例如让 `lan.example.com` 的 A 记录指向宿主内网 IP，用 DNS-01 验证申请证书（Caddy、acme.sh 等都支持），在内网用反向代理以 HTTPS 转发到宿主。
- Chrome 等浏览器第一次从公网页面访问内网地址时，可能会询问是否允许访问本地网络设备，需要允许；拒绝后该地址一直探测失败。
- 宿主要允许前端来源（`--allow-origin`），对每个地址同样适用。
- 反向代理要转发 WebSocket，否则终端视图连不上（见 [security.md](security.md#反向代理)）。
- 「按 WiFi 名称、网段自动选择地址」尚未提供：浏览器读不到这些信息，桌面端和手机端将后续支持。现在可以用上面的手动固定。

## 注意事项

- 宿主列表和各宿主的令牌保存在这个前端所在浏览器的本地存储中；「移除」会一并删除该宿主的令牌、草稿和标签页记录。各宿主的会话、草稿互不混用。
- 要展示或分享屏幕时，可以隐藏宿主地址：宿主列表里的「隐藏地址」，或首页当前宿主旁的眼睛按钮。之后宿主列表、首页和侧栏地址标记的悬停提示都只显示「地址已隐藏」，设置保存在本设备，再点一次恢复。编辑宿主的表单仍显示地址，以便修改。
- 首页和添加宿主页底部显示前端版本（构建它的发布标签，如 `v0.20.2`）；进入宿主后，侧栏版本标记的悬停提示同时显示宿主版本和前端版本。
- 独立前端没有单独的「退出登录」按钮：不再使用某台宿主就在宿主列表里移除它。要在共用设备上彻底清理，用宿主列表底部的「退出并清除所有宿主…」，确认后删除此页面保存的全部宿主、令牌、草稿、标签页记录和本页设置。
- 代理层的认证（Basic Auth、SSO 等）与独立前端不兼容，见 [security.md](security.md#独立网页前端跨站访问)。

## CC-Switch 供应商与宿主版本

独立前端不会读取浏览器所在机器的 CC-Switch 文件。供应商来自当前选中宿主的 `/api/profiles`；切换宿主后重新获取目录，不复用另一台机器的选择。

供应商接口通过 source、schemaVersion 和 capabilities 声明兼容性。宿主缺少接口、仍返回旧导出目录、协议版本不支持，或未声明恢复/切换能力时，对应选择器会提示升级宿主，避免向旧后端发送不支持的供应商参数。与前端显示的发布版本相同也不能替代能力检查。

每次部署应从同一源码构建 `build`（内置网页）与 `build:standalone`（独立网页），使用同一个 `CC_REMOTE_VERSION`，随后重新编译宿主以嵌入对应网页。静态站点不应缓存 index.html；带哈希的资源可缓存。更新宿主服务后，需要等旧进程重启才会使用新后端；修改静态网页不会更新宿主程序。

本机开发预览可运行 `node scripts/serve-standalone.mjs web/dist-standalone 8788`。它只绑定 127.0.0.1，只有静态文件，没有 API 代理；宿主仍需允许 `http://127.0.0.1:8788`。正式远程部署遵循上面的 HTTPS 和来源配置。
