import {
  BrainCircuit, CalendarDays, Clock3, ExternalLink, FileSearch, Landmark, Link2, RefreshCw,
  Search, ShieldCheck, Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { DeskInit, ModPageContext } from "@newma-desk/contracts";
import type { WikiPageContext, WikiSubjectRef } from "@newma-desk/contracts";
import { connectModHost, MOD_SDK_VERSION, type ModHostConnection } from "@newma-desk/mod-sdk";

import { fetchPolicyDashboard, importOfficialPolicy, interpretPolicyEvent, policyDocument, PolicyImportRejectedError, refreshPolicyDashboard, reviewPolicyAssessment } from "./api";
import { PolicyDocumentPanel } from "./PolicyDocumentPanel";
import { PolicyResearchReport } from "./PolicyResearchReport";
import { PolicyCalendar } from "./PolicyCalendar";
import { policyCalendarEntries, type CalendarBasis } from "./calendar";
import { sourceCoverage, withinPolicyWindow } from "./research";
import { PolicyNotebook, type PolicyNotebookContext } from "./PolicyNotebook";
import type {
  PolicyDashboard, PolicyDocument, PolicyDocumentType, PolicyEntity, PolicyEvent, PolicyInterpretation, PolicyLifecycleStage,
} from "./types";

type View = "calendar" | "feed" | "interpretation" | "sources";
type DocumentTypeFilter = "all" | PolicyDocumentType;
type LifecycleFilter = "all" | PolicyLifecycleStage;
type EmbeddedHost = Extract<ModHostConnection, { embedded: true }>;
type EventView = Exclude<View, "sources">;
type PolicyLoadState = {
  requestId: number;
  status: "loading" | "ready" | "partial" | "error";
  error: string | null;
};
type ImportReceipt = Awaited<ReturnType<typeof importOfficialPolicy>>;
type PolicyImportState = {
  status: "idle" | "importing" | "reading" | "ready" | "list-error" | "rejected" | "unconfirmed";
  message?: string;
  receipt?: ImportReceipt;
};
type PolicyOperationKind = "review" | "document" | "interpretation";
type PolicyOperationState = {
  status: "idle" | "running" | "ready" | "error" | "unconfirmed";
  scope?: string;
  kind?: PolicyOperationKind; policyId?: string; title?: string; message?: string;
};
const OPERATION_LABELS: Record<PolicyOperationKind, string> = {
  review: "政策量级复核", document: "官方正文刷新", interpretation: "规则底稿生成",
};

const VIEW_META: Record<View, { id: string; title: string; description: string }> = {
  calendar: { id: "policy-calendar", title: "政策日历", description: "发布、明确施行与滚动预期日程" },
  feed: { id: "policy-flow", title: "政策流", description: "官方政策发布、量级与生命周期" },
  interpretation: { id: "policy-interpretation", title: "政策解读", description: "影响分析、历史推演与原文对比" },
  sources: { id: "policy-analysis", title: "政策渠道", description: "官方来源、采集状态与证据边界" },
};

function viewFromParams(params: URLSearchParams): View {
  const view = params.get("view");
  // Old standalone links may retain the previous mod after switching view.
  if (view === "calendar" || view === "feed" || view === "interpretation" || view === "sources") return view;
  const moduleId = params.get("mod") || params.get("modId");
  return (Object.keys(VIEW_META) as View[]).find(key => VIEW_META[key].id === moduleId) ?? "calendar";
}

function moduleIdFromParams(params: URLSearchParams): string {
  const moduleId = params.get("mod") || params.get("modId");
  return Object.values(VIEW_META).some(page => page.id === moduleId) ? moduleId! : VIEW_META[viewFromParams(params)].id;
}

const LEVEL_LABELS = { 1: "执行级", 2: "行业级", 3: "战略级" } as const;
const CERTAINTY_LABELS = {
  official: "官方日期", "calendar-rule": "固定日历", "expected-window": "预期窗口",
} as const;
const COLLECTOR_LABELS: Record<string, string> = {
  ready: "最近采集成功", degraded: "部分渠道未成功或待采集", unavailable: "最近采集不可用", "not-configured": "采集器未配置", pending: "尚未采集",
};
const DOCUMENT_TYPE_LABELS: Record<PolicyDocumentType, string> = {
  "formal-policy": "正式政策", "policy-interpretation": "政策解读",
  "meeting-speech": "会议讲话", "implementation-update": "执行动态", "macro-data": "宏观数据",
};
const LIFECYCLE_LABELS: Record<PolicyLifecycleStage, string> = {
  scheduled: "待发布", solicitation: "征求意见", published: "正式发布", effective: "已生效",
  amended: "修订", adjusted: "调整", repealed: "废止", expired: "失效",
};
const ALL_LIFECYCLE_STAGES = Object.keys(LIFECYCLE_LABELS) as PolicyLifecycleStage[];
const VIEW_LIFECYCLE_STAGES: Record<EventView, readonly PolicyLifecycleStage[]> = {
  calendar: ["scheduled", "solicitation", "published", "effective", "amended", "adjusted"],
  feed: ["published", "amended", "adjusted", "repealed", "expired"],
  interpretation: ["published", "effective", "amended", "adjusted", "repealed", "expired"],
};
const VIEW_ALL_LABELS: Record<EventView, string> = {
  calendar: "全部日程", feed: "全部动态", interpretation: "全部政策",
};

function belongsToView(event: PolicyEvent, view: EventView) {
  if (!VIEW_LIFECYCLE_STAGES[view].includes(event.lifecycleStage)) return false;
  if (view === "calendar") return true;
  if (event.status !== "published") return false;
  return view !== "interpretation" || event.documentType === "formal-policy";
}

function parentOrigin() {
  const configured = import.meta.env.VITE_PARENT_ORIGIN?.trim();
  if (configured) return configured;
  const { protocol, hostname, port, origin } = window.location;
  // The packaged local page is served by the API, while its Desk host uses 5888.
  return ["127.0.0.1", "localhost"].includes(hostname) && port === "8911"
    ? `${protocol}//${hostname}:5888`
    : origin;
}

function dateLabel(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", weekday: "short" })
    .format(new Date(value + "T00:00:00"));
}

function monthLabel(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long" })
    .format(new Date(value + "-01T00:00:00"));
}

function timestampLabel(value?: string | null) {
  if (!value) return "尚无成功记录";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "时间待核验";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(timestamp));
}

function sourceState(collector: PolicyDashboard["collector"] | undefined, sourceId: string) {
  const feed = collector?.feeds.find((item) => item.sourceId === sourceId);
  if (collector?.configured === false || (collector?.configured === undefined && collector?.status === "not-configured")) return "unconfigured";
  if (!feed || feed.status === "pending") return "pending";
  if (feed.status === "partial") return "partial";
  if (feed.status !== "ok") return "failed";
  const timestamp = Date.parse(feed.lastSuccessAt || "");
  const now = Date.now();
  if (!Number.isFinite(timestamp) || timestamp > now) return "unknown-time";
  return now - timestamp >= 24 * 3600_000 ? "stale" : "recent";
}

const SOURCE_STATE_LABELS: Record<string, string> = {
  unconfigured: "未配置", pending: "待采集", partial: "部分采集", failed: "上次异常", "unknown-time": "时间待核验",
  stale: "上次成功 · 超24小时", recent: "上次成功",
};

function buildContext(
  moduleId: string,
  data: PolicyDashboard | null,
  selected: PolicyEvent | null,
  filters: Record<string, unknown>,
  wikiEntity?: PolicyEntity,
  interpretation?: PolicyInterpretation,
  document?: PolicyDocument,
  documentReadError?: string,
  documentReading = false,
  notebook?: PolicyNotebookContext,
  refresh?: PolicyLoadState,
  policyImport?: PolicyImportState,
  policyOperation?: PolicyOperationState,
): ModPageContext {
  const currentView = filters.view as View;
  const wiki = selected ? policyWikiContext(selected, wikiEntity) : undefined;
  const successfulTimes = (data?.collector.feeds ?? []).flatMap((feed) =>
    feed.lastSuccessAt && Number.isFinite(Date.parse(feed.lastSuccessAt)) ? [feed.lastSuccessAt] : []);
  const asOf = successfulTimes.sort((left, right) => Date.parse(right) - Date.parse(left))[0];
  const relatedPolicies = selected
    ? (data?.events ?? [])
      .filter((event) => selected.relatedPolicyIds.includes(event.id))
      .map((event) => ({
        id: event.id,
        title: event.title,
        date: event.date,
        summary: event.summary,
        sourceUrl: event.sourceUrl,
      }))
    : [];
  const visibleBlocks = currentView === "interpretation"
    ? [
        { id: "selected-policy", type: "policy-document", title: "当前政策" },
        { id: "official-document", type: "policy-evidence", title: "官方正文证据" },
        { id: "research-followup", type: "policy-followup", title: "研究跟踪" },
        ...(interpretation ? [
          { id: "rule-baseline", type: "policy-interpretation", title: "证据研究底稿" },
          { id: "transmission", type: "policy-hypotheses", title: "投资传导与验证" },
          { id: "official-text-comparison", type: "policy-comparison", title: "官方正文差异" },
        ] : []),
      ]
    : currentView === "sources"
      ? [{ id: "policy-sources", type: "source-registry", title: "官方政策渠道" }]
      : [
          {
            id: currentView === "calendar" ? "policy-calendar" : "policy-feed",
            type: currentView === "calendar" ? "event-calendar" : "policy-feed",
            title: currentView === "calendar" ? "发布与施行日程" : "政策流",
          },
          { id: "policy-assessment", type: "policy-assessment", title: "政策量级评估" },
        ];
  return {
    view: { id: moduleId, title: VIEW_META[currentView].title },
    visibleBlocks,
    selection: selected ? {
      policyId: selected.id,
      title: selected.title,
      date: selected.date,
      institution: selected.institution,
      category: selected.category,
      level: selected.level,
      lifecycleStage: selected.lifecycleStage,
      documentType: selected.documentType,
      summary: selected.summary,
      rationale: selected.rationale,
      marketScope: selected.marketScope,
      sourceUrl: selected.sourceUrl,
      documentEvidence: selected.documentEvidence ?? null,
      lifecycleBasis: selected.lifecycleBasis ?? "title-rule",
    } : {},
    filters,
    data: {
      source: "official-policy-registry",
      freshness: refresh?.status !== "error" && data?.collector.status === "ready" && data.collector.feeds.length > 0 && data.collector.feeds.every((feed) =>
        feed.lastSuccessAt && Date.now() - Date.parse(feed.lastSuccessAt) >= 0
          && Date.now() - Date.parse(feed.lastSuccessAt) < 24 * 3600_000,
      ) ? "fresh" : asOf ? "stale" : "unknown",
      ...(asOf ? { asOf } : {}),
      summary: {
        refresh,
        policyOperation: policyOperation ? {
          status: policyOperation.status, kind: policyOperation.kind,
          policyId: policyOperation.policyId, title: policyOperation.title, message: policyOperation.message,
        } : undefined,
        import: {
          status: policyImport?.status ?? "idle", message: policyImport?.message,
          policyId: policyImport?.receipt?.event.id, title: policyImport?.receipt?.event.title,
          sourceUrl: policyImport?.receipt?.event.sourceUrl,
        },
        displayingPreviousData: Boolean(data && (refresh?.status === "loading" || refresh?.status === "error")),
        ...(data ? {
          dashboard: data.summary,
          pageGeneratedAt: data.generatedAt,
          relatedPolicies,
          collector: data.collector,
          documentRead: { status: documentReading ? "running" : documentReadError ? "failed" : document?.status || "missing", error: documentReadError || null },
          ...(document ? { officialDocument: { ...document, paragraphs: undefined } } : {}),
          ...(interpretation ? { ruleAnalysis: { ...interpretation, document: undefined,
            documentRevision: interpretation.document?.revision, sourceDocumentFetchedAt: interpretation.document?.fetchedAt,
            bodyVersionMismatch: Boolean(document?.revision && interpretation.document?.revision && document.revision !== interpretation.document.revision),
          } } : {}),
          ...(notebook?.policyId === selected?.id ? { researchFollowup: notebook } : {}),
        } : {}),
      },
    },
    actions: [
      {
        id: "policy.refresh", label: "刷新政策数据", available: refresh?.status !== "loading"
          && policyOperation?.status !== "running" && !["importing", "reading"].includes(policyImport?.status ?? ""),
        inputSchema: { type: "object", additionalProperties: false },
      },
      ...(moduleId === "policy-interpretation" ? [{
        id: "policy.interpret",
        label: "交给配置的 Agent 深入解读",
        available: selected?.status === "published",
      }] : []),
    ],
    ...(wiki ? { wiki } : {}),
    tasks: [],
  };
}

function policyAgentPrompt(event: PolicyEvent): string {
  return [
    `请用快速、轻量的方式深入解读当前政策《${event.title}》。`,
    "先读取当前「政策解读」Mod 的结构化页面上下文；以 selection、relatedPolicies、ruleAnalysis 和官方链接为证据。",
    "输出核心结论、已知事实、影响推断、历史差异、关键不确定性和最需要关注的三件事。",
    "优先引用 officialDocument 中的正文与日期；区分网页发布、成文、施行、采集时间。政策量级理由是判断，不是官方事实。",
    "不得把摘要当作政策全文；没有两份官方正文时，明确说明不能进行逐条对比，不要补造数据。",
    "researchFollowup 是用户研究草稿/跟踪记录，跟踪状态不是投资验证结论。若 bodyVersionMismatch 为真，明确指出底稿与当前正文版本不一致。",
    "researchFollowup.saveStatus 与 draftChanged 表示保存状态；saving/unsaved/error 不能说已保存。storageMode=local 是当前单用户政策服务的本机笔记，不与 Desk 工作区同步；desk 才是用户工作区。storageRevision 是本页已读取或成功写入的持久记录版本；冲突后不代表服务端最新版本，也不是官方正文版本。",
  ].join("\n");
}

function wikiSubject(entity: PolicyEntity): WikiSubjectRef {
  return {
    type: entity.type, canonicalId: entity.canonicalId, displayName: entity.displayName,
    ...(entity.market ? { market: entity.market } : {}),
    ...(entity.symbol ? { symbol: entity.symbol } : {}),
    ...(entity.assetType ? { assetType: entity.assetType } : {}),
  };
}

function policyWikiContext(event: PolicyEvent, primaryEntity?: PolicyEntity): WikiPageContext {
  const primarySubject: WikiSubjectRef = primaryEntity ? wikiSubject(primaryEntity) : {
    type: "topic", canonicalId: `topic:policy:${event.id}`, displayName: event.title.slice(0, 160),
  };
  return {
    primarySubject,
    relatedSubjects: event.entities.filter((entity) => entity.canonicalId !== primarySubject.canonicalId).map(wikiSubject),
    conceptIds: event.entities.filter((entity) => entity.type === "concept").map((entity) => entity.canonicalId),
    intent: "policy.monitor", timeframe: "policy-lifecycle", snapshotId: `policy:${event.id}`,
  };
}

function PolicyRow({ event, active, onSelect }: {
  event: PolicyEvent; active: boolean; onSelect(): void;
}) {
  return (
    <button type="button" className={"policy-row" + (active ? " selected" : "")} onClick={onSelect}>
      <time>{dateLabel(event.date)}</time>
      <i className={"level-dot l" + event.level} />
      <span className="row-body">
        <span className="row-tags">
          <b className={"level-tag l" + event.level}>L{event.level} {LEVEL_LABELS[event.level]}</b>
          <em>{LIFECYCLE_LABELS[event.lifecycleStage]}</em>{LIFECYCLE_LABELS[event.lifecycleStage] !== DOCUMENT_TYPE_LABELS[event.documentType] ? <em>{DOCUMENT_TYPE_LABELS[event.documentType]}</em> : null}{event.status === "awaiting-verification" ? <em>待核验</em> : null}
          {event.status === "published" ? <em className={event.documentEvidence?.status === "available" ? "evidence-ready" : "evidence-missing"}>{event.documentEvidence?.status === "available" ? `正文 v${event.documentEvidence.revision}` : "正文待读取"}</em> : null}
        </span>
        <strong>{event.title}</strong><small>{event.institution} · {event.category}</small>
      </span>
    </button>
  );
}

function InterpretationReport({ report }: { report: PolicyInterpretation }) {
  return <div className="interpretation-report">
    <div className="interpretation-mode"><ShieldCheck /><strong>证据研究底稿</strong><span>事实与推断分开；AI 分析使用 Desk 当前配置的 Agent</span></div>
    <PolicyResearchReport report={report} />
    <section><h3><ShieldCheck />证据分层</h3><div className="analysis-columns"><div><b>{report.impactAnalysis.basis === "official-text-excerpts" ? "官方正文节选" : "采集摘要（非全文）"}</b>{report.impactAnalysis.facts.map((item) => <p key={item}>{item}</p>)}</div><div><b>量级判断（非官方事实）</b>{report.assessment?.rationale.map((item) => <p key={item}>{item}</p>)}</div><div><b>不确定性</b>{report.impactAnalysis.uncertainties.map((item) => <p key={item}>{item}</p>)}</div></div></section>
    <section><h3><Clock3 />历史摘要参考</h3>{report.historicalComparison.matchedPolicies.length ? <div className="history-matches">{report.historicalComparison.matchedPolicies.map((item) => <span key={item.id}>{item.date} · {item.title}</span>)}</div> : <p className="muted-note">尚未识别到更早的同系列正式文件。</p>}<div className="comparison-points"><div><b>新增要素</b>{report.historicalComparison.added.map((item) => <span key={item}>{item}</span>)}</div><div><b>缺少要素</b>{report.historicalComparison.removed.map((item) => <span key={item}>{item}</span>)}</div><div><b>共同要素</b>{report.historicalComparison.shared.map((item) => <span key={item}>{item}</span>)}</div></div><small>{report.historicalComparison.note}</small></section>
    <a className="source-link" href={report.sourceUrl} target="_blank" rel="noreferrer"><ExternalLink />查看官方原文</a>
  </div>;
}

export function PolicyAnalysisApp() {
  const moduleId = useMemo(() => moduleIdFromParams(new URLSearchParams(window.location.search)), []);
  const embedded = window.parent !== window;
  const [connection, setConnection] = useState<{ host?: EmbeddedHost; config?: DeskInit; epoch: number }>();
  const [error, setError] = useState("");
  const epoch = useRef(0);
  const isCurrent = useCallback((value: number) => epoch.current === value, []);
  useEffect(() => {
    const controller = new AbortController();
    let close = () => {}, unsubscribe = () => {};
    let previousScope = "";
    void connectModHost({
      modId: moduleId, parentOrigin: parentOrigin(), sdkVersion: MOD_SDK_VERSION,
      capabilities: ["actions", "agent", "context", "theme", "storage"], signal: controller.signal,
    }).then((host) => {
      close = host.close;
      if (controller.signal.aborted) { host.close(); return; }
      if (!host.embedded) {
        if (embedded) throw new Error("Desk 连接未建立，未回退匿名访问");
        setConnection({ epoch: epoch.current });
        return;
      }
      const applyConfig = (config: DeskInit) => {
        if (controller.signal.aborted) return;
        document.documentElement.dataset.theme = config.environment.theme;
        // Token renewal within the same session keeps drafts. A different
        // identity, session or grant must not inherit the old workspace.
        const scope = JSON.stringify([config.user.id, config.workspace.id, config.instanceId,
          config.session?.id, Boolean(config.session?.accessToken), config.gateways,
          [...config.grants.permissions].sort(), [...(config.grants.actions ?? [])].sort()]);
        if (scope !== previousScope) {
          const hadScope = Boolean(previousScope);
          previousScope = scope;
          epoch.current += 1;
          if (hadScope) flushSync(() => setConnection(undefined));
        }
        setConnection({ host, config, epoch: epoch.current });
      };
      applyConfig(host.config);
      unsubscribe = host.subscribe(applyConfig);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "页面连接失败，未使用匿名访问");
    });
    return () => { epoch.current += 1; controller.abort(); unsubscribe(); close(); };
  }, [moduleId, embedded]);
  if (!connection) return <main className="policy-app"><p role={error ? "alert" : "status"}>{error || "等待政策页面授权连接…"}</p></main>;
  return <PolicyWorkspace key={connection.epoch} host={connection.host} hostConfig={connection.config}
    epoch={connection.epoch} isCurrent={isCurrent} />;
}

function PolicyWorkspace({ host, hostConfig, epoch, isCurrent }: {
  host?: EmbeddedHost; hostConfig?: DeskInit; epoch: number; isCurrent(value: number): boolean;
}) {
  const moduleParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const moduleId = moduleIdFromParams(moduleParams);
  const defaultView = viewFromParams(moduleParams);
  const embedded = window.parent !== window;
  const [data, setData] = useState<PolicyDashboard | null>(null);
  const [error, setError] = useState("");
  const [loadState, setLoadState] = useState<PolicyLoadState>({ requestId: 0, status: "loading", error: null });
  const loading = loadState.status === "loading";
  const [refreshKey, setRefreshKey] = useState(0);
  const refreshSequence = useRef(0);
  const requestRunning = useRef(true);
  const activeRequest = useRef<AbortController | undefined>(undefined);
  const pendingRefresh = useRef<{
    requestId: number; resolve(value: unknown): void; reject(error: Error): void;
  } | undefined>(undefined);
  const [view, setView] = useState<View>(defaultView);
  const [documentType, setDocumentType] = useState<DocumentTypeFilter>("all");
  const [lifecycle, setLifecycle] = useState<LifecycleFilter>("all");
  const [level, setLevel] = useState<0 | 1 | 2 | 3>(0);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(moduleParams.get("policy"));
  const connectionReady = true;
  const consumedRefresh = useRef(0);
  const evidenceScope = JSON.stringify([moduleId, hostConfig?.user.id, hostConfig?.workspace.id,
    hostConfig?.instanceId, hostConfig?.grants.permissions]);
  const canWritePolicy = connectionReady && (!hostConfig || Boolean(hostConfig.session?.accessToken
    && hostConfig.grants.permissions.includes("investment.read") && hostConfig.grants.permissions.includes("storage.write")));
  const [notebookContext, setNotebookContext] = useState<PolicyNotebookContext>();
  const [operation, setOperation] = useState<PolicyOperationState>({ status: "idle" });
  const operationRequest = useRef<{ controller: AbortController; scope: string; state: PolicyOperationState } | undefined>(undefined);
  const scopedOperation: PolicyOperationState = operation.scope === evidenceScope ? operation : { status: "idle" };
  const operationRunning = scopedOperation.status === "running";
  const interpreting = operationRunning && operation.kind === "interpretation";
  const [interpretations, setInterpretations] = useState<Record<string, PolicyInterpretation>>({});
  const [wikiEntityId, setWikiEntityId] = useState<string | null>(null);
  const [documents, setDocuments] = useState<Record<string, PolicyDocument>>({});
  const readingId = operationRunning && operation.kind === "document" ? operation.policyId : null;
  const documentLookup = useRef<AbortController | undefined>(undefined);
  const [documentErrors, setDocumentErrors] = useState<Record<string, string>>({});
  const [importUrl, setImportUrl] = useState("");
  const [importState, setImportState] = useState<PolicyImportState>({ status: "idle" });
  const importRequest = useRef<AbortController | undefined>(undefined);
  const importing = importState.status === "importing" || importState.status === "reading";
  const [calendarMonth, setCalendarMonth] = useState("");
  const [calendarBasis, setCalendarBasis] = useState<CalendarBasis>("all");
  const [calendarMode, setCalendarMode] = useState<"month" | "agenda">(() => window.innerWidth <= 560 ? "agenda" : "month");
  const [selectedCalendarId, setSelectedCalendarId] = useState<string | null>(null);
  const [institution, setInstitution] = useState("all");
  const [evidenceOnly, setEvidenceOnly] = useState(false);
  const [feedDays, setFeedDays] = useState(moduleParams.has("policy") ? 0 : 90);
  const [sourceAnomalies, setSourceAnomalies] = useState(false);
  const restoreView = useCallback((nextView: View, policyId: string | null = null) => {
    setView(nextView);
    setDocumentType("all"); setLifecycle("all");
    setSelectedId(policyId); setSelectedCalendarId(null);
    setWikiEntityId(null); setInstitution("all"); setEvidenceOnly(false);
  }, []);
  useEffect(() => {
    // Embedded navigation and module identity remain owned by Desk/newma.
    if (embedded) return;
    const restore = () => {
      const params = new URLSearchParams(window.location.search);
      restoreView(viewFromParams(params), params.get("policy"));
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [embedded, restoreView]);
  const institutions = useMemo(() => [...new Set((data?.events ?? []).filter((event) => event.status === "published").map((event) => event.institution))].sort(), [data]);

  const filteredByCommon = useMemo(() => (data?.events ?? []).filter((event) => {
    if (view === "sources" || !belongsToView(event, view)) return false;
    if (view !== "interpretation" && documentType !== "all" && event.documentType !== documentType) return false;
    if (level && event.level !== level) return false;
    if (view !== "calendar" && institution !== "all" && event.institution !== institution) return false;
    if (view !== "calendar" && evidenceOnly && event.documentEvidence?.status !== "available") return false;
    if (view === "feed" && data && !withinPolicyWindow(event, data.today, feedDays)) return false;
    const needle = query.trim().toLowerCase();
    return !needle || [event.title, event.institution, event.category, ...event.marketScope]
      .join(" ").toLowerCase().includes(needle);
  }).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)), [data, documentType, level, query, view, institution, evidenceOnly, feedDays]);
  const filtered = useMemo(() => lifecycle === "all"
    ? filteredByCommon
    : filteredByCommon.filter((event) => event.lifecycleStage === lifecycle),
  [filteredByCommon, lifecycle]);
  const lifecycleCounts = useMemo(() => {
    const counts = Object.fromEntries(ALL_LIFECYCLE_STAGES.map((stage) => [stage, 0])) as Record<PolicyLifecycleStage, number>;
    for (const event of filteredByCommon) counts[event.lifecycleStage] += 1;
    return counts;
  }, [filteredByCommon]);

  const activeMonth = calendarMonth || data?.today.slice(0, 7) || new Date().toISOString().slice(0, 7);
  const calendarEntries = useMemo(() => policyCalendarEntries(filtered).filter((entry) =>
    entry.date.startsWith(activeMonth) && (calendarBasis === "all" || entry.kind === calendarBasis)),
  [filtered, activeMonth, calendarBasis]);
  const selectedCalendarEntry = calendarEntries.find((entry) => entry.id === selectedCalendarId)
    ?? calendarEntries.find((entry) => entry.event.id === selectedId) ?? calendarEntries[0];
  const selected = view === "calendar" ? selectedCalendarEntry?.event ?? null
    : filtered.find((event) => event.id === selectedId) ?? filtered[0] ?? null;
  const evidenceOwner = useRef(evidenceScope);
  const currentInterpretation = selected && evidenceOwner.current === evidenceScope ? interpretations[selected.id] : undefined;
  const currentDocument = selected && evidenceOwner.current === evidenceScope ? documents[selected.id] : undefined;
  const currentDocumentError = selected && evidenceOwner.current === evidenceScope ? documentErrors[selected.id] : undefined;
  const operationScope = JSON.stringify([evidenceScope, view, selected?.id]);
  const operationScopeRef = useRef(operationScope);
  operationScopeRef.current = operationScope;
  const currentDocumentReading = readingId !== null && readingId === selected?.id;
  const wikiEntity = selected?.entities.find((entity) => entity.canonicalId === wikiEntityId);
  const filters = useMemo(() => ({ view, documentType, lifecycle, level, query,
    ...(view === "feed" || view === "interpretation" ? { institution, evidenceOnly, ...(view === "feed" ? { days: feedDays } : {}), visiblePolicyIds: filtered.map((event) => event.id) } : {}),
    ...(view === "sources" ? { anomaliesOnly: sourceAnomalies, visibleSources: (data?.sources ?? [])
      .filter((source) => !sourceAnomalies || sourceState(data?.collector, source.id) !== "recent")
      .map((source) => ({ id: source.id, name: source.name, ...sourceCoverage(source, data?.events ?? []) })) } : {}),
    ...(view === "calendar" ? { month: activeMonth, dateBasis: calendarBasis, calendarMode,
      selectedDate: selectedCalendarEntry ? { date: selectedCalendarEntry.date, kind: selectedCalendarEntry.kind } : null,
      visibleDates: calendarEntries.map((entry) => ({ id: entry.id, policyId: entry.event.id, title: entry.event.title, date: entry.date, kind: entry.kind, label: entry.label })),
    } : {}),
  }), [documentType, level, lifecycle, query, view, activeMonth, calendarBasis, calendarMode, calendarEntries, selectedCalendarEntry, institution, evidenceOnly, feedDays, filtered, sourceAnomalies, data]);
  const contextModuleId = embedded ? moduleId : VIEW_META[view].id;
  const contextRef = useRef(buildContext(contextModuleId, data, selected, filters, wikiEntity, currentInterpretation, currentDocument, currentDocumentError, currentDocumentReading));
  const scopedNotebook = hostConfig
    ? notebookContext?.userId === hostConfig.user.id && notebookContext?.workspaceId === hostConfig.workspace.id ? notebookContext : undefined
    : !host && notebookContext?.storageMode === "local" ? notebookContext : undefined;
  contextRef.current = buildContext(contextModuleId, data, selected, filters, wikiEntity, currentInterpretation, currentDocument, currentDocumentError, currentDocumentReading, scopedNotebook, loadState, importState, scopedOperation);

  const requestRefresh = useCallback(() => {
    if (!connectionReady) throw new Error("页面连接尚未就绪，未执行匿名刷新。");
    if (operationRequest.current) throw new Error("政策业务操作尚未完成，请等待本次结果。");
    if (importRequest.current) throw new Error("政策正在导入或回读，请等待本次结果。");
    if (requestRunning.current || pendingRefresh.current) throw new Error("政策数据正在读取或刷新，请等待本次结果；不会重复采集。");
    const requestId = ++refreshSequence.current;
    requestRunning.current = true;
    setLoadState({ requestId, status: "loading", error: null });
    setRefreshKey(requestId);
    return requestId;
  }, [connectionReady]);

  useEffect(() => {
    evidenceOwner.current = evidenceScope;
    setData(null);
    setInterpretations({}); setDocuments({}); setDocumentErrors({}); setNotebookContext(undefined);
  }, [evidenceScope]);
  useEffect(() => () => {
    const request = operationRequest.current;
    if (!request) return;
    request.controller.abort();
    operationRequest.current = undefined;
    setOperation({ ...request.state, status: "unconfirmed",
      message: "页面、政策或工作区已切换，原操作结果未确认；服务端可能已执行，请核对记录，不会自动重试。" });
  }, [operationScope]);
  useEffect(() => {
    if (!connectionReady || !selected || selected.status !== "published") return;
    const id = selected.id;
    const controller = new AbortController();
    documentLookup.current = controller;
    void policyDocument(id, false, controller.signal, hostConfig).then((document) => {
      if (controller.signal.aborted) return;
      if (document.status === "available" && (document.revision ?? 0) >= (documents[id]?.revision ?? 0)) {
        setDocumentErrors((current) => { const next = { ...current }; delete next[id]; return next; });
      }
      setDocuments((current) => current[id]?.status === "available" && (
        document.status !== "available" || (current[id].revision ?? 0) > (document.revision ?? 0)
      ) ? current : { ...current, [id]: document });
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setDocumentErrors((current) => ({ ...current, [id]: reason instanceof Error ? reason.message : "正文记录读取失败" }));
    });
    return () => controller.abort();
  }, [selected?.id, evidenceScope, connectionReady, hostConfig?.session?.accessToken]);

  useEffect(() => {
    document.title = VIEW_META[view].title + " · Newma-Desk";
    if (!document.documentElement.dataset.theme) document.documentElement.dataset.theme = "light";
  }, [view]);

  useEffect(() => {
    if (!connectionReady) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    requestRunning.current = true;
    setLoadState({ requestId: refreshKey, status: "loading", error: null }); setError("");
    const refreshing = refreshKey > consumedRefresh.current;
    consumedRefresh.current = refreshKey;
    const request = refreshing ? refreshPolicyDashboard : fetchPolicyDashboard;
    void request(controller.signal, hostConfig).then((payload) => {
      if (controller.signal.aborted) return;
      setData(payload); setSelectedId((current) => current ?? payload.events[0]?.id ?? null);
      const status = payload.collector.status;
      if (refreshing && status !== "ready" && status !== "degraded") {
        const message = status === "not-configured" ? "采集器尚未配置，未完成政策采集；页面日程或旧数据不代表本次刷新成功。"
          : "本次政策采集不可用，未取得有效的新来源结果；旧数据不代表刷新成功。";
        setError(message);
        setLoadState({ requestId: refreshKey, status: "error", error: message });
      } else {
        setLoadState({ requestId: refreshKey, status: refreshing && status === "degraded" ? "partial" : "ready", error: null });
      }
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) {
        const message = reason instanceof Error ? reason.message : "政策数据读取失败";
        setError(message); setLoadState({ requestId: refreshKey, status: "error", error: message });
      }
    }).finally(() => { if (!controller.signal.aborted) requestRunning.current = false; });
    return () => controller.abort();
  }, [refreshKey, connectionReady, evidenceScope, hostConfig?.session?.accessToken]);

  useEffect(() => host?.setContextProvider(() => isCurrent(epoch) ? contextRef.current
    : { ...buildContext(moduleId, null, null, { view: defaultView }), actions: [] }), [host, epoch, isCurrent, moduleId, defaultView]);
  useEffect(() => { if (isCurrent(epoch)) host?.publishContext(contextRef.current); }, [data, filters, host, selected, wikiEntity, currentDocument, currentInterpretation, currentDocumentError, currentDocumentReading, scopedNotebook, loadState, importState, operation, epoch, isCurrent]);
  useEffect(() => () => {
    importRequest.current?.abort();
    importRequest.current = undefined;
    setImportState({ status: "idle" });
  }, [evidenceScope]);
  useEffect(() => {
    const pending = pendingRefresh.current;
    if (!pending || loadState.requestId !== pending.requestId || loadState.status === "loading") return;
    pendingRefresh.current = undefined;
    if (loadState.status === "error") pending.reject(new Error(loadState.error || "政策刷新失败"));
    else pending.resolve({ refreshed: true, status: loadState.status, context: contextRef.current });
  }, [loadState]);
  useEffect(() => () => {
    const pending = pendingRefresh.current;
    if (!pending) return;
    pendingRefresh.current = undefined;
    const message = "页面或工作区已切换，未确认政策刷新结果；不会自动重试。";
    pending.reject(new Error(message));
    activeRequest.current?.abort();
    requestRunning.current = false;
    setLoadState((current) => ({ ...current, status: "error", error: message }));
  }, [evidenceScope, hostConfig?.session?.accessToken]);
  useEffect(() => host?.setUiActionHandler((actionId) => {
    if (!isCurrent(epoch)) throw new Error("页面授权已更新，旧操作未执行");
    if (actionId !== "policy.refresh") throw new Error("政策分析不支持动作 " + actionId);
    const requestId = requestRefresh();
    return new Promise((resolve, reject) => { pendingRefresh.current = { requestId, resolve, reject }; });
  }), [host, requestRefresh, epoch, isCurrent]);

  const upcomingDates = useMemo(() => policyCalendarEntries(data?.events ?? []).filter((entry) =>
    entry.date >= (data?.today ?? "") && entry.kind !== "publication"), [data]);
  const nextEvent = upcomingDates[0];
  const feedState = useMemo(() => new Map(
    (data?.collector.feeds ?? []).map((item) => [item.sourceId, item]),
  ), [data]);
  const healthyFeeds = data?.collector.feeds.filter((item) => item.status === "ok").length ?? 0;
  const collectedItems = data?.collector.feeds.reduce((sum, item) => sum + item.items, 0) ?? 0;
  const collectorLabel = data?.collector.configured === false ? "采集器未配置" : COLLECTOR_LABELS[data?.collector.status ?? ""] || "采集状态未知";
  const collectorBasis = data?.collector.mode === "rsshub-live" ? "本次采集结果"
    : data?.collector.feeds.some((feed) => feed.lastAttemptAt) ? "历史采集记录，未检测当前连接" : "尚无采集记录，未检测当前连接";
  const months = useMemo(() => {
    const grouped = new Map<string, PolicyEvent[]>();
    for (const event of filtered) {
      const key = event.date.slice(0, 7);
      grouped.set(key, [...(grouped.get(key) ?? []), event]);
    }
    return [...grouped.entries()].sort(([left], [right]) => (view === "calendar" ? left.localeCompare(right) : right.localeCompare(left)));
  }, [filtered, view]);
  const relatedEvents = useMemo(() => selected ? (data?.events ?? []).filter(
    (event) => selected.relatedPolicyIds.includes(event.id),
  ).sort((left, right) => left.date.localeCompare(right.date)) : [], [data, selected]);
  const comparisonBase = selected?.comparison ? data?.events.find(
    (event) => event.id === selected.comparison?.basePolicyId,
  ) : undefined;
  const configuredAgentAvailable = Boolean(host);
  const activeLifecycleStages = view === "sources" ? [] : VIEW_LIFECYCLE_STAGES[view];

  function navigateView(nextView: View, policyId: string | null = null) {
    if (!embedded) {
      const url = new URL(window.location.href);
      url.searchParams.set("view", nextView);
      url.searchParams.set("mod", VIEW_META[nextView].id);
      url.searchParams.delete("modId");
      if (policyId) url.searchParams.set("policy", policyId);
      else url.searchParams.delete("policy");
      if (url.href !== window.location.href) window.history.pushState(window.history.state, "", url);
    }
    setView(nextView);
  }

  function changeView(nextView: View) {
    if (nextView === view) return;
    navigateView(nextView);
    restoreView(nextView);
  }

  function openRelated(event: PolicyEvent) {
    setDocumentType("all"); setLifecycle("all"); setLevel(0); setQuery("");
    setInstitution("all"); setEvidenceOnly(false); setFeedDays(0);
    navigateView(belongsToView(event, "feed") ? "feed" : "calendar", event.id);
    setSelectedId(event.id);
    setCalendarMonth(event.date.slice(0, 7)); setSelectedCalendarId(null);
    setWikiEntityId(null);
  }

  function selectLifecycle(stage: LifecycleFilter) {
    setLifecycle(stage);
  }

  async function runPolicyOperation(kind: PolicyOperationKind, execute: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>) {
    if (!selected || operationRequest.current || importRequest.current || requestRunning.current) return;
    const state: PolicyOperationState = { kind, scope: evidenceScope, policyId: selected.id, title: selected.title, status: "running",
      message: `${OPERATION_LABELS[kind]}进行中。` };
    const request = { controller: new AbortController(), scope: operationScope, state };
    operationRequest.current = request;
    const isCurrent = () => operationRequest.current === request && !request.controller.signal.aborted
      && operationScopeRef.current === request.scope;
    setOperation(state); setError("");
    if (kind === "document") {
      documentLookup.current?.abort();
      setDocumentErrors((current) => ({ ...current, [selected.id]: "" }));
    }
    try {
      await execute(request.controller.signal, isCurrent);
      if (isCurrent()) setOperation({ ...state, status: "ready", message: `${OPERATION_LABELS[kind]}已完成。` });
    } catch (reason) {
      if (!isCurrent()) return;
      const message = reason instanceof Error && !(reason instanceof TypeError) ? reason.message : `${OPERATION_LABELS[kind]}结果未确认，请核对记录。`;
      setOperation({ ...state, status: "error", message: message + " 原有证据保留，不会自动重试。" });
      if (kind === "document") setDocumentErrors((current) => ({ ...current, [selected.id]: message }));
    } finally {
      if (operationRequest.current === request) operationRequest.current = undefined;
    }
  }

  async function confirmLevel(nextLevel: 1 | 2 | 3) {
    if (!selected) return;
    await runPolicyOperation("review", async (signal, isCurrent) => {
      const reviewed = await reviewPolicyAssessment(selected.id, nextLevel, "页面人工确认", signal, hostConfig);
      if (!isCurrent()) return;
      if (reviewed.id !== selected.id || reviewed.level !== nextLevel || reviewed.assessmentStatus !== "reviewed") {
        throw new Error("量级复核回执与本次提交不一致，未确认保存结果。");
      }
      setData((current) => current ? {
        ...current,
        events: current.events.map((event) => event.id === reviewed.id ? { ...event, ...reviewed } : event),
        summary: {
          ...current.summary,
          level3: current.events.reduce((total, event) => total + ((event.id === reviewed.id ? reviewed : event).level === 3 ? 1 : 0), 0),
        },
      } : current);
    });
  }

  async function generateInterpretation() {
    if (!selected || selected.status !== "published") return;
    await runPolicyOperation("interpretation", async (signal, isCurrent) => {
      const result = await interpretPolicyEvent(selected.id, signal, hostConfig);
      if (!isCurrent()) return;
      if (result.policyId !== selected.id || (currentDocument?.revision
          && (!result.document?.revision || result.document.revision < currentDocument.revision))) {
        throw new Error("研究底稿对应政策或正文版本不匹配，请核对原文。");
      }
      setInterpretations((current) => ({ ...current, [selected.id]: result }));
    });
  }

  async function readDocument() {
    if (!selected || selected.status !== "published") return;
    const id = selected.id;
    await runPolicyOperation("document", async (signal, isCurrent) => {
      const document = await policyDocument(id, true, signal, hostConfig);
      if (!isCurrent()) return;
      if (document.status !== "available" || !Number.isSafeInteger(document.revision)
          || (document.revision ?? 0) < Math.max(1, currentDocument?.revision ?? 1)) {
        throw new Error("本次正文回执缺失或版本退回，未替换已保存的证据。");
      }
      setDocuments((current) => ({ ...current, [id]: document }));
      setData((current) => current ? { ...current, events: current.events.map((event) => event.id === id
        ? { ...event, documentEvidence: { ...document, text: undefined, paragraphs: undefined, attachments: undefined } }
        : event) } : current);
    });
  }

  async function reloadImportedPolicy(result: ImportReceipt, controller: AbortController) {
    setImportState({ status: "reading", receipt: result, message: "政策已导入，正在读取更新后的列表。" });
    try {
      const payload = await fetchPolicyDashboard(controller.signal, hostConfig);
      if (controller.signal.aborted) return;
      if (!payload.events.some((event) => event.id === result.event.id)) throw new Error("列表尚未包含已导入政策。");
      setLoadState((current) => ({ ...current, status: "ready", error: null })); setError("");
      setData(payload); setDocuments((current) => ({ ...current, [result.event.id]: result.document }));
      setLevel(0); setQuery(""); setDocumentType("all"); setLifecycle("all");
      setInstitution("all"); setEvidenceOnly(false); setFeedDays(0);
      if (!embedded || view === "interpretation") navigateView(result.event.documentType === "formal-policy" ? "interpretation" : "feed", result.event.id);
      setSelectedId(result.event.id);
      setCalendarMonth(result.event.date.slice(0, 7)); setSelectedCalendarId(null);
      setImportState({ status: "ready", receipt: result, message: "政策已导入，列表已更新。" });
    } catch {
      if (!controller.signal.aborted) setImportState({
        status: "list-error", receipt: result,
        message: "政策已导入，但列表未更新；已保留导入回执和原列表，请重新读取列表，不要重复导入。",
      });
    }
  }

  async function importPolicy() {
    if (!canWritePolicy) return;
    const submittedUrl = importUrl.trim();
    if (!submittedUrl || importRequest.current || operationRequest.current || requestRunning.current) return;
    const controller = new AbortController();
    importRequest.current = controller;
    setImportState({ status: "importing", message: "正在导入官方政策…" }); setError("");
    try {
      const result = await importOfficialPolicy(submittedUrl, controller.signal, hostConfig);
      if (controller.signal.aborted) return;
      setImportUrl((current) => current.trim() === submittedUrl ? "" : current);
      await reloadImportedPolicy(result, controller);
    } catch (reason) {
      if (!controller.signal.aborted) setImportState(reason instanceof PolicyImportRejectedError
        ? { status: "rejected", message: reason.message }
        : { status: "unconfirmed", message: "导入结果未确认。链接已保留，请先核对政策列表和原文；不会自动重复提交。" });
    } finally {
      if (importRequest.current === controller) importRequest.current = undefined;
    }
  }

  async function rereadImport() {
    if (!importState.receipt || importRequest.current || operationRequest.current || requestRunning.current) return;
    const controller = new AbortController();
    importRequest.current = controller;
    try { await reloadImportedPolicy(importState.receipt, controller); }
    finally { if (importRequest.current === controller) importRequest.current = undefined; }
  }

  function exportResearch() {
    if (!selected || !currentInterpretation) return;
    const artifact = {
      ...currentInterpretation,
      schemaVersion: "newma-desk.policy-research.v1", policyDate: selected.date,
      reviewStatus: "unreviewed",
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(artifact, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = `policy-research-${selected.id}.json`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <main className="policy-root" data-view={view}>
      {!embedded ? <header className="policy-header">
        {!embedded ? <div data-mod-page-title><span>POLICY INTELLIGENCE</span><h1>{VIEW_META[view].title}</h1><p>{VIEW_META[view].description}</p></div> : null}
        <button type="button" onClick={requestRefresh} disabled={loading || importing || operationRunning} title="刷新政策数据">
          <RefreshCw size={17} className={loading ? "spin" : ""} /><span>刷新</span>
        </button>
      </header> : null}

      <section className="summary-strip" aria-label="政策监测摘要">
        <div><CalendarDays /><span>下一日期</span><strong>{nextEvent?.date.slice(5).replace("-", "/") ?? "--"}</strong><small>{nextEvent ? `${nextEvent.label} · ${nextEvent.event.title}` : "暂无已载入日程"}</small></div>
        <div><ShieldCheck /><span>战略级政策</span><strong>{data?.summary.level3 ?? "—"}</strong><small>三级量级</small></div>
        <div><Clock3 /><span>未来日期</span><strong>{data ? upcomingDates.length : "—"}</strong><small>明确施行＋日程窗口</small></div>
        <div><Landmark /><span>官方渠道</span><strong>{data?.sources.length ?? "—"}</strong><small>一手来源优先</small></div>
      </section>

      {!embedded || view !== "sources" ? <section className="policy-toolbar">
        {!embedded ? <div className="segmented" role="tablist">
          <button className={view === "calendar" ? "active" : ""} onClick={() => changeView("calendar")}><CalendarDays />政策日历</button>
          <button className={view === "feed" ? "active" : ""} onClick={() => changeView("feed")}><FileSearch />政策流</button>
          <button className={view === "interpretation" ? "active" : ""} onClick={() => changeView("interpretation")}><BrainCircuit />政策解读</button>
          <button className={view === "sources" ? "active" : ""} onClick={() => changeView("sources")}><Landmark />渠道</button>
        </div> : null}
        {view !== "sources" ? <label className="search-box"><Search /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索政策、机构、行业" /></label> : null}
        {view !== "sources" && view !== "interpretation" ? <select aria-label="文档类型" value={documentType} onChange={(event) => setDocumentType(event.target.value as DocumentTypeFilter)}>
          <option value="all">全部类型</option>{Object.entries(DOCUMENT_TYPE_LABELS).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select> : null}
        {view === "feed" || view === "interpretation" ? <select aria-label="发布机构" value={institution} onChange={(event) => setInstitution(event.target.value)}><option value="all">全部机构</option>{institutions.map((name) => <option key={name}>{name}</option>)}</select> : null}
        {view === "feed" ? <select aria-label="发布范围" value={feedDays} onChange={(event) => setFeedDays(Number(event.target.value))}><option value={30}>近 30 天</option><option value={90}>近 90 天</option><option value={0}>全部历史</option></select> : null}
        {view === "feed" || view === "interpretation" ? <label className="evidence-filter"><input type="checkbox" checked={evidenceOnly} onChange={(event) => setEvidenceOnly(event.target.checked)} />已有正文</label> : null}
        {view !== "sources" ? <div className="level-filter">
          {[0, 3, 2, 1].map((item) => <button key={item} className={level === item ? "active" : ""} onClick={() => setLevel(item as 0 | 1 | 2 | 3)}>{item === 0 ? "全部量级" : "L" + item}</button>)}
        </div> : null}
      </section> : null}
      {view !== "sources" && data ? <section className="lifecycle-strip" aria-label={`${VIEW_META[view].title}阶段筛选`}>
        <button type="button" className={lifecycle === "all" ? "active" : ""} onClick={() => selectLifecycle("all")}><span>{VIEW_ALL_LABELS[view]}</span><b>{filteredByCommon.length}</b></button>
        {activeLifecycleStages.map((stage) => <button type="button" className={lifecycle === stage ? "active" : ""} onClick={() => selectLifecycle(stage)} key={stage}><span>{LIFECYCLE_LABELS[stage]}</span><b>{lifecycleCounts[stage]}</b></button>)}
      </section> : null}

      {error ? <div className="error-banner">{error}{loadState.status === "error" ? data ? " · 保留已载入资料，请核验各来源时间。" : " · 尚未取得政策数据，不能将空白或缺失值视为零。" : ""}</div> : null}
      {view !== "sources" ? <form className="official-import" onSubmit={(event) => { event.preventDefault(); void importPolicy(); }}>
        <input aria-label="官方政策链接" type="url" value={importUrl} onChange={(event) => setImportUrl(event.target.value)} placeholder="粘贴官方政策正文链接，不接受媒体转述" />
        <button disabled={!canWritePolicy || loading || importing || operationRunning || !importUrl.trim()}>{importing ? "正在处理…" : "导入官方政策"}</button>
      </form> : null}
      {importState.status !== "idle" ? <div className="collector-note" role="status">
        <div><span>{importState.message}{importState.receipt ? ` · ${importState.receipt.event.title}` : ""}</span></div>
        {importState.status === "list-error" ? <button type="button" disabled={loading || operationRunning} onClick={() => void rereadImport()}>重新读取列表</button> : null}
      </div> : null}
      {scopedOperation.status !== "idle" ? <div className="collector-note" role="status"><div>
        <strong>{scopedOperation.title}</strong><span>{scopedOperation.message}</span>
      </div></div> : null}
      {connectionReady && !canWritePolicy ? <p className="muted-note">当前页面为只读研究权限；导入、正文抓取和人工复核请到已授权的政策解读页操作。</p> : null}
      {data ? <div className="collection-health" role="status"><span className={`health-light ${data.collector.mode === "rsshub-live" ? data.collector.status : "recorded"}`} /><span>{loading ? "正在刷新，当前仍为已载入资料 · " : loadState.status === "error" ? "本次刷新失败 · " : ""}{collectorLabel} · {collectorBasis} · 最近记录 {healthyFeeds}/{data.collector.feeds.length} 个渠道成功 · 最近尝试 {data.collector.collectedAt ? timestampLabel(data.collector.collectedAt) : "未知"}</span>{embedded ? <button type="button" onClick={requestRefresh} disabled={loading || importing || operationRunning}><RefreshCw size={14} className={loading ? "spin" : ""} />刷新</button> : null}</div> : null}
      {view === "sources" ? (
        <section className="source-view">
          <div className="section-heading"><div><span>OFFICIAL SOURCES</span><h2>官方来源与采集状态</h2></div><p>采集只作为发现入口，研究结论始终回链官方原文。</p></div>
          <div className="source-coverage-heading"><label><input type="checkbox" checked={sourceAnomalies} onChange={(event) => setSourceAnomalies(event.target.checked)} />只看异常、过期或未配置渠道</label><span>正文覆盖仅统计本地已载入记录，不代表官方完整文库；24小时仅为本机提示阈值。</span></div>
          <div className="source-table">
            <div className="source-row head"><span>机构 / 研究范围</span><span>正文覆盖</span><span>采集状态 / 最近成功</span><span>入口</span></div>
            {data?.sources.filter((source) => !sourceAnomalies || sourceState(data.collector, source.id) !== "recent").map((source) => <div className="source-row" key={source.id}>
              <div className="source-identity"><strong>{source.name}</strong><small>{source.categories.join(" · ")}</small></div><div className="source-coverage"><b>{sourceCoverage(source, data.events).readable} / {sourceCoverage(source, data.events).discovered}</b><small>正文可读 / 已载入</small></div>
              <div className="source-adapter"><div><code>{source.rssHubPath ?? "官方页面"}</code><small>最后成功：{timestampLabel(feedState.get(source.id)?.lastSuccessAt)}</small><small>最近尝试：{timestampLabel(feedState.get(source.id)?.lastAttemptAt)}</small>{feedState.get(source.id)?.reason ? <details><summary>查看采集说明</summary><p>{feedState.get(source.id)?.reason}</p></details> : null}</div>{source.rssHubPath ? <em className={sourceState(data.collector, source.id) === "recent" ? "ok" : sourceState(data.collector, source.id) === "failed" ? "failed" : "caution"}>{SOURCE_STATE_LABELS[sourceState(data.collector, source.id)]}</em> : <em>官方页</em>}</div>
              <a href={source.url} target="_blank" rel="noreferrer">打开<ExternalLink /></a>
            </div>)}
          </div>
          <div className="collector-note"><ShieldCheck /><div><strong>{data?.collector.foundation} · {collectorLabel}</strong><span>{collectorBasis} · 最近记录 {healthyFeeds}/{data?.collector.feeds.length ?? 0} 个渠道成功 · 各渠道返回 {collectedItems} 条（可能重复）</span></div><code>{data?.collector.revision.slice(0, 12)}</code></div>
        </section>
      ) : view === "interpretation" ? (
        <div className="interpretation-workspace">
          <section className="interpretation-list">
            <div className="section-heading"><div><span>AI POLICY RESEARCH</span><h2>已发布政策</h2></div><p>{filtered.length} 条</p></div>
            {loading ? <div className="empty-state">正在读取政策数据</div> : filtered.map((event) => <PolicyRow event={event} active={selected?.id === event.id} onSelect={() => setSelectedId(event.id)} key={event.id} />)}
          </section>
          <section className="interpretation-pane">
            {selected ? <>
              <header className="interpretation-header"><div><span className={"level-tag l" + selected.level}>L{selected.level} · {selected.assessmentStatus === "reviewed" ? "人工确认" : "规则初筛"}</span><h2>{selected.title}</h2><p>{selected.institution} · 发布记录 {selected.date}</p></div><div className="interpretation-actions"><button type="button" onClick={() => void generateInterpretation()} disabled={loading || importing || operationRunning}>{interpreting ? <RefreshCw className="spin" /> : <ShieldCheck />}{interpreting ? "正在生成…" : "生成研究底稿"}</button>{currentInterpretation ? <button type="button" onClick={exportResearch}>导出研究底稿</button> : null}{configuredAgentAvailable ? <button type="button" onClick={() => { host?.publishContext(contextRef.current); host?.requestAgent({ mode: "ask", prompt: policyAgentPrompt(selected) }); }}><Sparkles />问 Agent</button> : null}</div></header>
              <PolicyDocumentPanel document={currentDocument} reading={readingId === selected.id} error={currentDocumentError} disabled={!canWritePolicy || loading || importing || operationRunning} onRead={() => void readDocument()} />
              {currentInterpretation?.document?.revision && currentDocument?.revision && currentInterpretation.document.revision !== currentDocument.revision ? <p className="document-error">当前底稿引用正文 #{currentInterpretation.document.revision}，最新正文为 #{currentDocument.revision}。请重新生成并复核，旧底稿未自动更新。</p> : null}
              {currentInterpretation ? <InterpretationReport report={currentInterpretation} /> : <div className="interpretation-empty"><BrainCircuit /><strong>先核验正文，再判断投资影响</strong><span>研究底稿不依赖模型；AI 分析使用 Desk 配置的 Newma、本地 CLI 或 Copilot，不强制连接 Newma。</span></div>}
              <PolicyNotebook key={`${selected.id}:${hostConfig?.user.id}:${hostConfig?.workspace.id}`}
                config={hostConfig} standalone={!host} policyId={selected.id} report={currentInterpretation}
                documentRevision={currentDocument?.revision}
                onContext={setNotebookContext}
                onRestore={(report) => setInterpretations((current) => ({ ...current, [selected.id]: report }))} />
            </> : <div className="empty-state">选择一条已发布政策</div>}
          </section>
        </div>
      ) : (
        <div className="policy-workspace">
          <section className="event-pane">
            <div className="section-heading"><div><span>{view === "calendar" ? "POLICY TIMELINE" : "POLICY FEED"}</span><h2>{view === "calendar" ? "发布与施行日程" : "官方发布研究清单"}</h2></div><p>{filtered.length} 条 · {filtered.filter((event) => event.documentEvidence?.status === "available").length} 份正文</p></div>
            {loading ? <div className="empty-state">正在读取政策数据</div> : !data ? <div className="empty-state">政策数据未取得，无法判断政策数量与日程。</div> : view === "calendar" ? <PolicyCalendar
              month={activeMonth} today={data?.today ?? ""} basis={calendarBasis} mode={calendarMode}
              entries={calendarEntries} selectedId={selectedCalendarEntry?.id ?? null}
              onMonth={setCalendarMonth} onBasis={setCalendarBasis} onMode={setCalendarMode}
              onSelect={(entry) => { setSelectedCalendarId(entry.id); setSelectedId(entry.event.id); }}
            /> : !months.length ? <div className="empty-state">没有匹配的政策</div> : months.map(([month, events]) => (
              <section className="month-group" key={month}><h3>{monthLabel(month)}</h3>{events.map((event) => <PolicyRow event={event} active={selected?.id === event.id} onSelect={() => setSelectedId(event.id)} key={event.id} />)}</section>
            ))}
          </section>
          <aside className="detail-pane">
            {selected ? <>
              <div className="detail-status"><span className={"level-tag l" + selected.level}>L{selected.level} {LEVEL_LABELS[selected.level]}</span><span>{LIFECYCLE_LABELS[selected.lifecycleStage]}</span><span>{selected.lifecycleBasis === "official-effective-date" ? "施行条款已识别" : "状态按标题初筛"}</span>{LIFECYCLE_LABELS[selected.lifecycleStage] !== DOCUMENT_TYPE_LABELS[selected.documentType] ? <span>{DOCUMENT_TYPE_LABELS[selected.documentType]}</span> : null}<span>{CERTAINTY_LABELS[selected.certainty]}</span></div>
              <h2>{selected.title}</h2><p className="detail-summary">{selected.summary}</p>
              <dl>{view === "calendar" && selectedCalendarEntry?.kind === "effective" ? <div><dt>{selectedCalendarEntry.label}</dt><dd>{selectedCalendarEntry.date}</dd></div> : null}<div><dt>{selected.status === "published" ? "发布记录" : "日程窗口"}</dt><dd>{selected.date}</dd></div><div><dt>发布机构</dt><dd>{selected.institution}</dd></div><div><dt>政策分类</dt><dd>{selected.category}</dd></div><div><dt>影响范围</dt><dd>{selected.marketScope.join("、")}</dd></div></dl>
              {selected.status === "published" ? <PolicyDocumentPanel document={currentDocument} reading={readingId === selected.id} error={currentDocumentError} disabled={!canWritePolicy || loading || importing || operationRunning} onRead={() => void readDocument()} /> : null}
              {selected.entities.length ? <section className="entity-block"><h3>关联实体 <span>规则识别</span></h3><div><button type="button" className={!wikiEntity ? "active" : ""} onClick={() => setWikiEntityId(null)}>当前政策</button>{selected.entities.map((entity) => <button type="button" className={wikiEntity?.canonicalId === entity.canonicalId ? "active" : ""} onClick={() => setWikiEntityId(entity.canonicalId)} title={`证据：${entity.evidence} · 置信度 ${Math.round(entity.confidence * 100)}%`} key={entity.canonicalId}>{entity.displayName}<small>{entity.type === "industry" ? "行业" : entity.type === "concept" ? "概念" : entity.type === "etf" ? "ETF" : "股票"}</small></button>)}</div><p>点击标签会更新页面顶部的关联研究 Mod。</p></section> : null}
              <section className="assessment-block"><h3>量级评估依据</h3><p>{selected.assessmentStatus === "reviewed" ? "人工确认" : "规则初筛"} · 置信度 {Math.round(selected.assessmentConfidence * 100)}%</p><ul>{selected.rationale.map((item) => <li key={item}>{item}</li>)}</ul><div className="review-levels" aria-label="人工确认量级">{([1, 2, 3] as const).map((item) => <button type="button" disabled={!canWritePolicy || loading || importing || operationRunning} className={selected.level === item && selected.assessmentStatus === "reviewed" ? "active" : ""} onClick={() => void confirmLevel(item)} key={item}>确认 L{item}</button>)}</div></section>
              {relatedEvents.length ? <section className="policy-chain"><h3><Link2 />关联文件 · {relatedEvents.length + 1}</h3><button type="button" className="current"><time>{selected.date}</time><span>{LIFECYCLE_LABELS[selected.lifecycleStage]}</span><strong>{selected.title}</strong></button>{relatedEvents.map((event) => <button type="button" onClick={() => openRelated(event)} key={event.id}><time>{event.date}</time><span>{LIFECYCLE_LABELS[event.lifecycleStage]}</span><strong>{event.title}</strong></button>)}</section> : null}
              {selected.comparison && comparisonBase ? <section className="comparison-block"><h3>摘要要素差异</h3><p>对比：{comparisonBase.title}</p><div><section><b>新增</b>{selected.comparison.added.length ? selected.comparison.added.map((item) => <span className="added" key={item}>{item}</span>) : <small>无明显新增要素</small>}</section><section><b>减少</b>{selected.comparison.removed.length ? selected.comparison.removed.map((item) => <span className="removed" key={item}>{item}</span>) : <small>无明显减少要素</small>}</section><section><b>共同</b>{selected.comparison.shared.length ? selected.comparison.shared.map((item) => <span key={item}>{item}</span>) : <small>无共同结构化要素</small>}</section></div><small>{selected.comparison.note}</small></section> : null}
              <a className="source-link" href={selected.sourceUrl} target="_blank" rel="noreferrer"><ExternalLink />查看官方原文</a>
              <section className="level-guide"><h3>三级量级口径</h3>{data?.assessment.map((item) => <div key={item.level}><b className={"level-tag l" + item.level}>L{item.level}</b><span><strong>{item.label}</strong><small>{item.definition}</small></span></div>)}</section>
            </> : <div className="empty-state">选择一条政策查看详情</div>}
          </aside>
        </div>
      )}
    </main>
  );
}
