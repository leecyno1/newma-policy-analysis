# 政策研究工程交接

本目录是政策研究唯一独立开发工程，包含全部4个Mod，不按页面拆仓。

- 前端：`src/`；独立API：`backend/newma_policy/`；完整RSSHub：`engines/rsshub-policy/`。
- Desk共享SDK/主题/Contracts固定在`vendor/`，不是指回Desk的软链接。升级依赖须同步审核，不能在此私改公共内核。
- 原生RSSHub基线`986552fea771967a873aecdee366d7872b35cf89`，来源目录tracked clean，按已知基线提取后叠加Desk发布源码；原生仓库未改。许可证和来源记录见THIRD_PARTY.md、engine-origins.json。
- 保留原业务规则、官方正文核验、版本比较、人工复核、Context/Action/主题；不新建Agent内核。
- Desk通过`app.state.policy_settings`注入原配置，保留原刷新生命周期；独立API默认使用项目库且不开定时采集，需显式`--enable-refresh`。字段与部署命令见README。
- 已执行：API32项、sdist→wheel和安装CLI；RSSHub冻结安装/完整build、27项离线测试。构建存在上游JSX namespace/eval警告，未在工程拆分中重写第三方引擎。
- 前端独立安装首次发现缺少jsdom、React及Node类型，已显式补齐；6项测试、类型检查、独立根路径与Desk路径构建全部通过。
- 尚未验收：四页完整浏览器交互、真实新版newma、生产切换；没有推送、部署、重启或迁移正式数据库。不要把工程构建通过写成业务/安全发布验收。

执行顺序：npm ci / npm test / 两路径构建；Python3.12冻结安装、pytest、uv build；RSSHub使用Node24.19.0及pnpm10.34.5冻结安装与build。修改后按Desk共同commit同步，不按文件时间覆盖。
