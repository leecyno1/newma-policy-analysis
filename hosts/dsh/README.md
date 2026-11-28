# Newma 政策研究 · DSH

在 DeepSeek Harness 侧栏的「政策研究」打开政策渠道、政策日历、政策流和政策解读。链接在新标签打开本机工作区，保留独立站的导航与本机单用户设置。

1. 下载并解压 [政策服务和前端发行包](https://github.com/leecyno1/newma-policy-analysis/releases/tag/policy-v0.5.0)，按包内 README 启动服务，沿用默认回环端口 `18953`。
2. 在 DSH Web 0.2.2-rc.5 中安装同版本的插件附件。替换路径后执行 `dsh plugin --profile web add 'file:/绝对路径/newma-policy-dsh-0.1.0.tgz'`，再启动或重载宿主。
3. 点击侧栏「政策研究」后选择工作区。查看实时采集数据需另行配置项目的 RSSHub。工作区使用本机政策库及本机笔记，插件没有 DSH 会话读取或 Agent 执行权限。

卸载使用 `dsh plugin --profile web remove newma-policy-dsh`，随后重载宿主。本机政策库由政策服务管理。
