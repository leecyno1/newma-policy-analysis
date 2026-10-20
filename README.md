# 政策研究：完整项目，4个Mod

src/包含渠道、日历、政策流和解读；backend/newma_policy/包含完整领域API；engines/rsshub-policy/保留RSSHub原生源码和许可证。SDK/主题为vendor固定包，无Desk仓库源码或workspace软链接依赖。

## 安装和构建

前端需要Node>=22/npm>=10，RSSHub按其package.json使用Node ^22.22.2或^24.15.0及pnpm10.34.5；Python使用3.12和uv。

1. npm ci && npm test
2. npm run build:standalone（根路径）；npm run build（Desk路径）
3. uv venv --python 3.12 .venv
4. UV_PROJECT_ENVIRONMENT="$PWD/.venv" uv sync --project backend --extra test --no-editable
5. .venv/bin/python -I -m pytest backend/tests
6. uv build --project backend
7. pnpm --dir engines/rsshub-policy install --frozen-lockfile --ignore-scripts
8. pnpm --dir engines/rsshub-policy build

首次生成backend/uv.lock后，复现安装加--frozen。引擎安装禁用生命周期脚本，不自动下载或启动浏览器；不运行RSSHub会访问全网的fullroutes测试。

## 独立运行

- .venv/bin/newma-policy --frontend-dist "$PWD/dist"：默认127.0.0.1:18953，同一进程提供根入口、/mod-runtime/policy-analysis/和/api/policy-analysis。
- 页面query为?view=sources、?view=calendar、?view=feed、?view=interpretation，并可按原声明传mod。
- POLICY_RESEARCH_DATABASE_PATH：本项目SQLite，默认用户状态目录，不连接Desk库。
- POLICY_RESEARCH_POLICY_RSSHUB_BASE_URL：显式RSSHub地址；不配置时保留官方渠道和日历窗口，采集状态not-configured，不伪造实时政策。
- POLICY_RESEARCH_POLICY_COLLECTOR_TIMEOUT_SECONDS和POLICY_RESEARCH_POLICY_REFRESH_SECONDS：原采集超时和刷新间隔。
- 定时采集须显式加--enable-refresh；默认不启动后台任务，页面手动刷新仍可用。
- RSSHub独立启动按其README，建议LISTEN_INADDR_ANY=0、PORT=18503；政策API的RSSHub URL须配套指定。原生引擎含可选浏览器路由，项目不自动启用浏览器。

开发npm run dev:standalone默认代理18953，可用VITE_API_PROXY_TARGET覆盖。跨Origin挂载前设置VITE_PARENT_ORIGIN。正式静态部署由本后端或反向代理同源提供/api。四页复用原Bridge、Context、Action和主题；独立未连接宿主时无Agent，挂载后继续由Desk/newma执行，不复制Agent内核。

## 同步

一个项目维护4个Mod和RSSHub配套引擎。Desk保留宿主配置和原刷新生命周期，运行路径不因IDE绑定自动切换。固定版本后按共同commit同步业务源码；依赖、声明、vendor和引擎原生专用文件单独审核。不双向复制数据库、凭据、缓存或构建产物；不自动推送、重启或部署。
