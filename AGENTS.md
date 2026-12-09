# 给 AI 编码代理和贡献者的约定

## 隐私与脱敏（提交前必查）

本仓库是公开仓库。提交、推送和发布之后很难撤回：2026-12-09 曾因提交里带有真实的系统用户名和邮箱，不得不重写全部历史并强制推送，而已发布的安装包里的旧内容改不了。所以要在写入时就避免，而不是事后清理。

**不要写入仓库的内容**

- 真实的系统用户名和家目录路径，例如 `C:\Users\<真名>\…`、`/home/<真名>/…`、`/Users/<真名>/…`。
- 真实的主机名、SSH 别名、内网域名和 IP、自己的域名。
- 邮箱地址（Git 提交的作者信息除外）、访问令牌、密钥、密码，包括从真实环境复制来的值。
- 代理工具的临时工作目录路径（带会话 ID 的 scratchpad、`AppData\Local\Temp\…`）。参考资料写成「本地检出的 X」，不要写它在本机的位置。

**示例、模拟数据、测试夹具和文档**一律使用中性占位：

| 用途 | 写法 |
|---|---|
| 用户名 | `demo`、`me` |
| Windows 路径 | `C:\Users\me\…` |
| Linux / macOS 路径 | `/home/me/…`、`/Users/me/…` |
| 邮箱 | `user@example.com` |
| 主机名 | `DEMO-PC`、`demo.lan`、`host-1` |
| 令牌和密钥 | `fixture-key-not-real` 这类明显的假值 |

注意：`web/src/backend/mock/` 的夹具和 `web/tests/` 里的字符串会被构建进前端包并随安装包发布，它们等同于公开内容。

**提交前自查**

```sh
git diff --cached -U0 | grep -nE 'C:[\\/]+Users[\\/]+[^\\/]+|/home/[a-z]+|/Users/[a-z]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}'
```

命中后逐条确认：占位值（`me`、`demo`、`example.com`）可以保留，其余都要替换。再用 `git status` 确认没有把构建产物或本地验证目录（`web/dist-release-check/`、`.test-data/`、`*.log`）加进去。

**已经泄漏时**

1. 先在新克隆里用 `git filter-repo --replace-text <规则文件>` 重写，再扫描 `--branches --tags` 的全部对象确认命中为 0。
2. 强制推送 `main` 和除最新版本外的全部 tag。一次推送超过 3 个 tag 不会触发 Release 工作流。
3. 删除最新版本的 Release 和 tag，再单独推送这个 tag 重新构建。
4. 清理本地分支、worktree、reflog 以及 `refs/codex/` 下的快照引用，然后 `git gc --prune=now`。
5. 已发布的安装包、fork 和缓存不受影响，需要时联系 GitHub 支持。
