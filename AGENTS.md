# 政策研究

本工程包含 4 个 Mod，不拆成单页仓库。业务源码在 src/，共享 SDK/主题为 vendor/ 固定包。
保留 Agent Bridge、Context、权限及 HTML 互动，不另建 Agent 内核。数据网关通过环境配置接入，不复制 Desk 服务。
不要覆盖 vendor/ 内共享实现；升级时从 Desk 重新发布固定依赖包。修改后执行 npm test、npm run build 和 npm run build:standalone。
当前是隔离候选，不是正式加载路径；业务缺口及宿主验收须如实记录。
