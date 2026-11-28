# 政策研究：完整项目，4个Mod

src/包含渠道、日历、政策流和解读；backend/newma_policy/包含完整领域API；engines/rsshub-policy/保留RSSHub原生源码和许可证。SDK/主题为vendor固定包，无Desk仓库源码或workspace软链接依赖。

## 安装和构建

前端需要Node>=22/npm>=10，RSSHub按其package.json使用Node ^22.22.2或^24.15.0及pnpm10.34.5；Python使用3.12和uv。

DeepSeek Harness 的四个政策工作区入口及安装步骤见 [DSH 插件](hosts/dsh/README.md)。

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
- 页面query支持原有?view=sources、?view=calendar、?view=feed、?view=interpretation，也支持仅?mod=policy-analysis / policy-calendar / policy-flow / policy-interpretation直达（兼容modId）。合法view优先，以兼容旧独立链接切页后留下的不匹配mod；未知ID不直接传给SDK，无明确页面时仍打开日历。
- 独立页切换页签同步 `view` 与对应 `mod`，移除过时modId别名，刷新及浏览器前进/后退恢复对应页签；保留部署前缀、其他参数、锚点和history.state，不重连SDK或重新读取整份列表。Context页面ID跟随实际可见页，证据作用域不因此重建。导入完成/关联文件跳转同时记录 `policy`；普通切页清除此定向参数，重复点击当前页签不增加历史。仅恢复页签与定向政策，不持久化所有筛选、日历月份或未保存笔记；嵌入页仍固定初始声明身份，不接管宿主浏览器历史。
- POLICY_RESEARCH_DATABASE_PATH：本项目SQLite，默认用户状态目录，不连接Desk库。
- 独立页的“研究跟踪”使用本机单用户笔记，默认在政策库旁保存 `<政策库文件主名>.notebook.sqlite3`；可用 `POLICY_RESEARCH_NOTEBOOK_PATH` 显式指定，不能与公共政策库为同一路径。读取不存在的笔记不建库，用户首次保存才创建；公共政策四张业务表不变，不迁移既有资料。
- 笔记包含研究结论、反证观察、跟踪状态、下次复核和原版本底稿（不重复存正文）。实际保存成功后才显示已保存；多标签冲突保留草稿、不覆盖，不自动重试。笔记在当前服务，不随浏览器清理，也不会自动同步至 Desk。此为本机单用户能力，不是多人后台或公网认证方案。
- POLICY_RESEARCH_POLICY_RSSHUB_BASE_URL：显式RSSHub地址；不配置时保留官方渠道和日历窗口，采集状态not-configured，不伪造实时政策。
- `collector.configured`只表示是否配置地址，不证明连接可用；已配置但尚无采集记录为pending。缓存读取保留各渠道最近尝试/成功时间，不当成本次采集；未配置时仍可查看历史记录。页面的24小时过期标记是本机提示阈值，不是官方发布频率。
- RSS/Atom有有效条目但混有缺标题、发布日期或官方HTTP链接的条目时，保留有效政策并标记partial，披露未采用数/响应条目数；不推进完整成功时间，缓存、页面和市场交叉证据保留同一缺口。正常排除非政策新闻、合法空订阅不算解析缺失；全部条目无效仍失败。引擎正文未完成与条目校验缺口分别列出，分母不同，不相加。政府网备用JSON按列表和字段类型校验，混合无效行同样部分保留；没有可用行则只报告该渠道失败，不中断其他渠道。计数仅覆盖本次响应（备用目录最多前60行），不是来源全部历史完整证明；不重算旧记录，下一次显式采集才采用此规则。
- 本机回环RSSHub请求不走系统或环境代理；远程RSSHub与中国政府网官方目录备用读取沿用原代理配置。连接失败不会自动重试或把旧记录当作本次成功。
- POLICY_RESEARCH_POLICY_COLLECTOR_TIMEOUT_SECONDS和POLICY_RESEARCH_POLICY_REFRESH_SECONDS：采集超时默认25秒、刷新间隔默认4小时。九渠道并发，冷启动实测约12秒，旧8秒预算会误报部分渠道超时；显式配置仍优先。
- 定时采集须显式加--enable-refresh；默认不启动后台任务，页面手动刷新仍可用。
- 上述约12秒只是历史样本，不是时延保证。2026-11-09整轮预算候选使用同一截止时间覆盖RSS响应、慢速正文和政府网备用；已成功渠道保留，超时渠道明确失败，调用方取消不冒充采集完成。API发送`X-Newma-Policy-Timeout-Ms`剩余预算；配套引擎在`/gov/*`按请求隔离期限，取消在途fetch/正文和排队等待，缓存等待者退出不取消其他调用者。缺该头的旧客户端沿用原行为，旧引擎不因此自动获得取消能力，必须配套加载。
- 取消采用协作式信号，不是进程强杀：不会因单个页面离开而取消其他等待方共用的刷新；已发出的远端请求无法撤销。队列等待立即拒绝，内部队列条目按公开到期接口清理（秒级），没有宣称立即删除队列节点或重做所有路由的网络实现。普通HTTP故障仍保留原重试策略，之后的fetch会先检查截止信号。最终实源8/9、25.02秒，统计局超时，工信部正常；不证明九源长期稳定。
- 统计局部分保留候选（2026-11-09）：有政策预算的请求仍尝试默认15篇，正文阶段预留剩余时间10%（最多500ms）用于返回。单篇失败/慢读保留已完成条目，`X-Newma-Policy-Partial: 完成数/目录数`与`Cache-Control: no-cache`明确不完整；全失败、目录失败或调用方取消不伪成功。单篇完整缓存继续复用，整份部分RSS不缓存，下一轮仍核验缺失项。API和页面使用partial/degraded，保留原完整成功时间，交叉证据仍列覆盖缺口；只保存原有事件/摘要，不新增全文档案或迁库。无预算旧调用仍按原严格方式；引擎、API、前端须配套。新包实采9/9、14.86秒只是单次样本，其他来源尚未实现同样的部分正文保留。
- 同一服务实例的手动刷新与定时采集共享正在执行的一轮，均等待真实结果；已结束后再次刷新会重新采集。关闭一个请求不会取消其他等待方，服务关闭会等待已开始的手动采集收尾。不同实例不共享，不作为跨进程锁或持久任务队列。
- 安装包在构建时写入release身份，`/api/health`上报包版本、源码commit/dirty及进程实例。sdist到wheel保留同一身份；进程启动后不读取当前目录Git或环境变量冒充加载版本。直接运行无构建身份的源码保留unknown；dirty包是候选，不能标记正式发布。此身份仅覆盖后端包，不证明前端、RSSHub或外部newma已加载。
- 施行日期候选支持本文件明确句式、页面标题中的文件全名及正文显式定义的简称，保留原文引句；不跨引用其他文件/条款寻找日期，不把“拟自”或目标年当明确施行，冲突日期保留待核验。新闻稿可提供施行日期证据，但不因此变成条例全文。网页发布、成文与施行分别展示；旧记录不自动重算，重新抓取后若日期证据改变会沿原机制保存新正文记录，旧底稿仍须复核。不能保证识别所有自然语言句式或判断法律效力。
- RSSHub独立启动按其README，建议LISTEN_INADDR_ANY=0、PORT=18503；政策API的RSSHub URL须配套指定。原生引擎含可选浏览器路由，项目不自动启用浏览器。

开发npm run dev:standalone默认代理18953，可用VITE_API_PROXY_TARGET覆盖。跨Origin挂载前设置VITE_PARENT_ORIGIN。正式静态部署由本后端或反向代理同源提供/api。四页复用原Bridge、Context、Action和主题；独立未连接宿主时无Agent，挂载后继续由Desk/newma执行，不复制Agent内核。

## 同步

### 同机 Desk 独立后端接入（候选）

独立进程设置 `POLICY_RESEARCH_ACCESS_MODE=desk`、`POLICY_RESEARCH_DESK_SCOPE_URL=http://127.0.0.1:8911/api/mods/runtime/policy-scope`，并显式指定本项目数据库。Desk 设置 `NEWMA_DESK_POLICY_ANALYSIS_API_URL=http://127.0.0.1:18953` 后才转发业务请求，同时不再启动自己的政策采集任务。默认配置仍保持原集成路径，不因编辑源码自动切换。仅限同机回环，不是公网认证部署方案；local 模式仍是本机单用户，携带 Desk 会话但未配置校验时拒绝访问。

四页读取及已声明刷新沿用 investment.read；导入、抓取正文、人工复核额外需要 storage.write，现有声明中由政策解读页提供。规则底稿不另执行模型。Desk 验发布修订/权限，独立端向固定回调再次验证；失联不退回本机匿名数据，不转 Cookie/自报用户或工作区。公开政策库属于项目实例，个人研究跟踪仍走 Desk 用户工作区存储，不复制认证、存储网关或迁移旧库。

本机笔记接口仅在独立 `local` 模式开放：GET/PUT `/api/policy-analysis/notebook/{policyId}`，PUT 为 `{value, expectedRevision}`，返回真实 `{value, revision}`。Desk 模式拒绝该入口；携带 Desk 会话访问 local API 也拒绝。页面仅在 Bridge 明确独立后使用本机接口，等待握手或缺 Desk 授权不回退。2026-11-05 候选已验源码/安装包、页面 DOM 与真实回环 HTTP，未同步 Desk 快照、未正式加载，真实浏览器/newma 仍待。

前端等待 Bridge 明确独立/嵌入后才查询；嵌入每次携带当前会话与实例。切工作区重读并拒绝旧结果，续期不重发刷新/导入，也不把只读回读当刷新成功。正式启用须配套前端、Desk 和独立包；真实浏览器/newma与正式切换另验。

### 市场交叉证据（候选）

GET `/api/policy-analysis/market-evidence`只读现有政策库，参数为`code`（六位ETF代码及.SH/.SZ）、`as_of`（最近150天内已结束日期）、`industry`、可重复的`aliases`（最多12项）。只关联截止日前90日已发布记录，最多展示8条并保留matchedCount、原日期、首次入库和事后参考说明；规则匹配不代表受益方向，pointInTimeVerified保持false。不采集、不导入、不抓正文、不读取私人笔记。

`status=ready`仅表示读取留存记录成功。`collectionCoverage`另列九渠道最近留存尝试的成功数、缺失渠道及尝试/成功时间；未采集为uncollected、存在缺口为partial、都有成功记录为recorded，后者也不是当前连接可用或90日历史完整证明。相同说明进入原有note，资金消费者、股票页面和Agent上下文沿用该结果；不重新采集、不修改旧复盘的冻结证据。

资金进程通过`CAPITAL_POLICY_API_URL`显式连接；local模式不依赖Desk在线，desk模式沿固定policy-scope回验当前签名。宿主仅为7个资金Mod的market.read及股票市场复盘的analysis.market-evidence开放此GET，不借此开放政策列表、采集或写操作；撤权、旧修订、错实例和失联拒绝。未切换正式服务。

### 受管启动与库检查

行业规则先排除“中国人民银行”等明确监管机构名称，保留商业银行、存款、信贷等实际行业词。读取旧记录时只复核机器生成的行业标签，不改原库标签、人工标签、证券/ETF标记或已冻结复盘。官方导入按已保存全文复核；缺全文则保留原标签，不能用短摘要否定全文判断，也不代表已核实标签正确。未匹配明确行业词不等于政策没有宏观影响。

市场证据GET现走独立只读路径：SQLite `mode=ro`＋`query_only`＋单个读事务，事件、最新正文与渠道状态保持同一快照，连接及时关闭；缺库、缺必要字段或坏JSON返回503，不自动建库/迁表，也不伪装零条。完整但确实空的库仍可返回ready/0，并披露未采集。最新正文批量读取，普通事件列表也不再逐条打开正文连接；市场响应不携带全文。其他政策页面的初始化/写流程不因此变成只读；WAL读取可能涉及SQLite共享内存协调，不保证整个文件系统零写入。2026-11-09源码/安装包和资金消费者隔离HTTP已验，未正式加载。

Desk启动器还须显式配置 `NEWMA_DESK_POLICY_ANALYSIS_WORKSPACE`，该目录必须有已安装本项目包的 `.venv/bin/python`；`POLICY_RESEARCH_DATABASE_PATH`须指向已确认的完整独立库。不回退系统Python，不自动创建空库或迁移共享库。可先运行 `.venv/bin/python -I -m newma_policy.app --check-state` 只读检查；完整独立库退出0，缺失/不完整/共享库退出2。`--require-existing-state`执行同一检查后才启动，CLI仅允许回环监听。

受管启动默认不开定时采集；显式 `POLICY_RESEARCH_ENABLE_REFRESH=true` 并配置RSSHub地址后才加 `--enable-refresh`。健康检查核对项目、desk权限模式和包内身份；已有服务复用，不重复占端口。2026-10-28已用隔离安装包和测试库验启动/复用/停止/重启及记录保留，未切正式库、运行路径或发布。

一个项目维护4个Mod和RSSHub配套引擎。Desk保留宿主配置和原刷新生命周期，运行路径不因IDE绑定自动切换。固定版本后按共同commit同步业务源码；依赖、声明、vendor和引擎原生专用文件单独审核。不双向复制数据库、凭据、缓存或构建产物；不自动推送、重启或部署。
