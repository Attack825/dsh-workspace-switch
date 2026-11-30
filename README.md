# dsh-workspace-switch

![CI](https://github.com/Attack825/dsh-workspace-switch/actions/workflows/ci.yml/badge.svg)

把当前会话切到另一个工作区——本地目录，或者远程 SSH 工作区——会话继续用，不用重开。

## 功能

- **会话标题旁的「工作区」按钮**：点开就是切换表单，不离开当前对话。
- **本地目录**：填路径，或点列表里的已有工作区。
- **远程工作区**：选一条已有连接、填远程目录；也可以直接填新机器的 host / 端口 / 用户 / 口令。
- **切换后继续聊**：会话历史、进程、权限都不动，只是当前目录换了。
- **远程连接自动登记**：切到新机器时，连接和远程工作区会一并写进 Remote-SSH 的配置，下次直接选。

## 安装

### 直接从 GitHub 安装

    dsh plugin --profile web add github:Attack825/dsh-workspace-switch

### Desktop

在 DSH Desktop 的「插件」页添加 GitHub 地址或包名 `dsh-workspace-switch`。

安装后刷新页面，会话标题右侧会出现「工作区」按钮。

## 使用

1. 在会话标题右侧点「工作区」。
2. 选「本地目录」或「远程工作区」。
   - 本地：填目录路径，或点下面的已有工作区。
   - 远程：选连接 + 填远程目录；要换服务器就勾「换成新机器」，填 host / 端口 / 用户 / 口令。
3. 点「切换」。

切换完成后表单会显示新的目录；侧栏没刷新就点「刷新页面」。

## 注意

- 在远程工作区里切换＝给这个工作区**改绑连接**：镜像目录和会话都不动，Remote-SSH 的工具下一次调用就走新机器。
- 只切目录，不搬文件。远程项目的内容要靠 `remote_ssh_sync` / `remote_ssh_push` 或版本控制同步。
- 远程工作区依赖 [Remote-SSH](https://github.com/ZhangFengshun/dsh-remote-ssh) 插件；没装时只能用本地目录。
- 切换只影响当前这条会话，同一工作区里的其它会话不变。

## License

MIT
