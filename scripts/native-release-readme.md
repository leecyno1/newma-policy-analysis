# Newma 政策研究 · 原生发行版

安装包包含四个政策入口的前端、Python 后端和 Newma Desk 模组声明。先解压并打开该目录，在 Python 3.12 环境执行。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install ./newma_policy_analysis-*.whl
.venv/bin/newma-policy --frontend-dist "$PWD/dist"
```

访问 `http://127.0.0.1:18953/`。服务使用本机单用户政策库，默认关闭定时刷新。要采集实时政策，请另行安装仓库中的 RSSHub 引擎并设置 `POLICY_RESEARCH_POLICY_RSSHUB_BASE_URL`。

在 DSH 中安装同一发行版本的插件附件，随后在侧栏选择「政策研究」。插件使用默认的回环地址。该模式由本机政策服务保存笔记。
