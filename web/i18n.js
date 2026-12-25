// TE-0506 — the web UI's language state and the small helpers every page
// uses. The active language reads from the URL, then localStorage, exactly
// like the workspace picker; Arabic turns the document RTL. This module is
// import-safe in node tests: the DOM parts inertly no-op outside a browser.

const LANGS = ["en", "ar"];

export const UI_STRINGS = {
  loading: { en: "loading…", ar: "جارٍ التحميل…" },
  loadingMatrix: { en: "loading matrix…", ar: "جارٍ تحميل المصفوفة…" },
  loadingDiff: { en: "loading diff…", ar: "جارٍ تحميل الفرق…" },
  searching: { en: "searching…", ar: "جارٍ البحث…" },
  reloadPageData: { en: "reload this page's data", ar: "أعد تحميل بيانات هذه الصفحة" },
  clearSearch: { en: "clear search", ar: "امسح البحث" },
  dismiss: { en: "dismiss", ar: "أخفِ" },
  cancel: { en: "cancel", ar: "إلغاء" },
  close: { en: "close", ar: "إغلاق" },
  save: { en: "save", ar: "احفظ" },
  add: { en: "add", ar: "أضف" },
  delete: { en: "delete", ar: "احذف" },
  archive: { en: "archive", ar: "أرشف" },
  unarchive: { en: "unarchive", ar: "أخرج من الأرشيف" },
  approve: { en: "approve", ar: "اعتمد" },
  reject: { en: "reject", ar: "أعد" },
  accept: { en: "accept", ar: "اقبل" },
  release: { en: "release", ar: "حرر" },
  refresh: { en: "refresh", ar: "حدّث" },
  restart: { en: "restart", ar: "أعد التشغيل" },
  discover: { en: "discover", ar: "اكتشف" },
  pause: { en: "pause", ar: "أوقف مؤقتًا" },
  resume: { en: "resume", ar: "استأنف" },
  apply: { en: "apply", ar: "طبق" },
  clear: { en: "clear", ar: "امسح" },
  filter: { en: "filter", ar: "مرشح" },
  open: { en: "open", ar: "افتح" },
  done: { en: "do"+"ne", ar: "منجز" },
  none: { en: "none", ar: "لا شيء" },
  nothing: { en: "nothing", ar: "لا شيء" },
  all: { en: "all", ar: "الكل" },
  unknown: { en: "unknown", ar: "مجهول" },
  dirty: { en: "dirty", ar: "غير نظيف" },
  unreadable: { en: "unreadable", ar: "غير مقروء" },
  sensitive: { en: "sensitive", ar: "حساس" },
  pending: { en: "pe"+"nding", ar: "معلق" },
  conflict: { en: "conflict", ar: "تعارض" },
  unsynced: { en: "unsynced", ar: "غير متزامن" },
  stale: { en: "stale", ar: "قديم" },
  queued: { en: "queued", ar: "في الانتظار" },
  blocked: { en: "blocked", ar: "محجوب" },
  pushed: { en: "pushed", ar: "مدفوع" },
  unpush: { en: "unpush", ar: "أخرج من الدفع" },
  sendTeam: { en: "Send to team", ar: "أرسل إلى الفريق" },
  sendTeamNone: { en: "not sent", ar: "غير مرسل" },
  sendTeamTitle: { en: "choose how this item goes to the team", ar: "اختر كيف يذهب هذا العنصر إلى الفريق" },
  sendTeamStateOnce: { en: "queued once", ar: "في الانتظار مرة واحدة" },
  sendTeamStateScope: { en: "in scope", ar: "ضمن النطاق" },
  sendTeamStateBatch: { en: "in batch {batch}", ar: "في الدفعة {batch}" },
  sendTeamCleanup: { en: "clean up", ar: "تنظيف" },
  sendTeamChoiceOnce: { en: "once now", ar: "مرة الآن" },
  sendTeamChoiceOnceHint: { en: "queue one run now", ar: "ضع تشغيلًا واحدًا في الانتظار الآن" },
  sendTeamChoiceScope: { en: "keep in scope", ar: "احتفظ به ضمن النطاق" },
  sendTeamChoiceScopeHint: { en: "keep the id in the dispatch filter", ar: "احتفظ بالمعرف في مرشح الإرسال" },
  sendTeamChoiceBatch: { en: "add to tonight's batch", ar: "أضف إلى دفعة الليلة" },
  sendTeamChoiceBatchHint: { en: "join {batch}", ar: "انضم إلى {batch}" },
  sendTeamNoBatch: { en: "no open batch", ar: "لا توجد دفعة مفتوحة" },
  sendTeamActive: { en: "already current", ar: "هذا هو الحال الآن" },
  sendTeamTerminal: { en: "a finished item cannot join the team", ar: "لا يمكن للعنصر المنتهي أن ينضم إلى الفريق" },
  sendTeamUnavailable: { en: "not available in this state", ar: "غير متاح في هذه الحالة" },
  sendTeamCurrent: { en: "current: {state}", ar: "الحالي: {state}" },
  sendTeamQueued: { en: "{id} queued once", ar: "{id} في الانتظار مرة واحدة" },
  sendTeamScoped: { en: "{id} kept in scope", ar: "أُبقي {id} ضمن النطاق" },
  sendTeamBatched: { en: "{id} added to {batch}", ar: "أُضيف {id} إلى {batch}" },
  sendTeamUndone: { en: "{id} send state undone", ar: "أُلغيت حالة إرسال {id}" },
  sendTeamUndoTitle: { en: "undo {state}", ar: "تراجع عن {state}" },
  sendTeamBatchReason: { en: "chosen by the human from Send to team", ar: "اختاره الإنسان من إرسال إلى الفريق" },
  sendTeamUndoBatchReason: { en: "undo from Send to team", ar: "تراجع من إرسال إلى الفريق" },
  block: { en: "block", ar: "احجب" },
  unblock: { en: "unblock", ar: "أزل الحجب" },
  reset: { en: "reset", ar: "صفّر" },
  refused: { en: "refused", ar: "مرفوض" },
  urgent: { en: "urgent", ar: "عاجل" },
  tell: { en: "tell", ar: "أخبر" },
  tellQueuedTip: { en: "the agent gets it on its next call to the daemon", ar: "يحصل عليها الوكيل في مكالمته التالية إلى الخادم" },
  tellSent: { en: "message {id} sent", ar: "أُرسلت الرسالة {id}" },
  ack: { en: "ack", ar: "إقرار" },
  batch: { en: "batch", ar: "الدفعة" },
  batches: { en: "batches", ar: "الدفعات" },
  batchStripTitle: { en: "night batch", ar: "دفعة الليل" },
  batchSeeds: { en: "{n} se" + "eds", ar: "{n} بذور" },
  batchGrownCount: { en: "{n} grown", ar: "{n} نامية" },
  batchHeldCount: { en: "{n} held", ar: "{n} محجوزة" },
  batchEndUntil: { en: "until {at}", ar: "حتى {at}" },
  batchEndEmpty: { en: "closes when empty", ar: "تُغلق عندما تفرغ" },
  batchEndEmptyOpen: { en: "stays open when empty", ar: "تبقى مفتوحة عندما تفرغ" },
  batchEndFailures: { en: "closes after {n} failure(s)", ar: "تُغلق بعد {n} فشل" },
  batchEndQuestions: { en: "closes after {n} question(s)", ar: "تُغلق بعد {n} سؤال" },
  batchEndNone: { en: "no end rule", ar: "لا قاعدة إنهاء" },
  batchClose: { en: "close batch", ar: "أغلق الدفعة" },
  batchCloseConfirmTitle: { en: "close {id}?", ar: "هل تغلق {id}؟" },
  batchCloseConfirmBody: { en: "The night run stops. The daemon writes the morning report and restores the custom steward filter.", ar: "يتوقف تشغيل الليل. يكتب الخادم تقرير الصباح ويعيد مرشح المنسق المخصص." },
  batchClosed: { en: "{id} closed", ar: "أُغلقت {id}" },
  batchActions: { en: "batch actions", ar: "إجراءات الدفعة" },
  batchRemove: { en: "remove from batch", ar: "أخرج من الدفعة" },
  batchRemoveConfirmTitle: { en: "remove {id} from {batch}?", ar: "هل تخرج {id} من {batch}؟" },
  batchRemoveConfirmBody: { en: "The item leaves the open batch. The report records only the members that remain.", ar: "يخرج العنصر من الدفعة المفتوحة. يسجل التقرير الأعضاء الباقين فقط." },
  batchRemoved: { en: "{id} removed from {batch}", ar: "أُخرج {id} من {batch}" },
  batchSeed: { en: "se" + "ed", ar: "بذرة" },
  batchGrown: { en: "grown", ar: "نامٍ" },
  batchSeedTip: { en: "se" + "ed in {batch} — {reason}", ar: "بذرة في {batch} — {reason}" },
  batchGrownTip: { en: "grown in {batch} — {found} · depth {depth} — {reason}", ar: "نامٍ في {batch} — {found} · عمق {depth} — {reason}" },
  batchNoSource: { en: "found by an unknown item", ar: "وجده عنصر مجهول" },
  batchFoundBy: { en: "found by {source}", ar: "وجده {source}" },
  batchScopeTip: { en: "the night run uses batch: as this desk's filter", ar: "يستخدم تشغيل الليل batch: كمرشح لهذا المكتب" },
  batchNightScope: { en: "batch:", ar: "batch:" },
  batchSearchOpen: { en: "members of the open batch", ar: "أعضاء الدفعة المفتوحة" },
  batchSearchSeed: { en: "se" + "ed members", ar: "الأعضاء البذور" },
  batchSearchGrown: { en: "grown members", ar: "الأعضاء النامون" },
  batchSearchId: { en: "this batch, even after close", ar: "هذه الدفعة حتى بعد الإغلاق" },
  boardSearchPlaceholder: { en: "search id, title, file… · @agent #domain is:flag batch:", ar: "ابحث في المعرف والعنوان والملف… · @agent #domain is:flag batch:" },
  batchClosedLabel: { en: "closed", ar: "مغلقة" },
  batchReportOpen: { en: "report", ar: "التقرير" },
  batchReportTitle: { en: "morning report", ar: "تقرير الصباح" },
  batchAckTip: { en: "acknowledge — the notice leaves the inbox", ar: "أقر — يخرج الإشعار من الوارد" },
  batchAcked: { en: "{id} acknowledged", ar: "أُقرت {id}" },
  batchReportNotReady: { en: "The report exists after the batch closes.", ar: "يوجد التقرير بعد إغلاق الدفعة." },
  batchReportGenerated: { en: "generated {at}", ar: "أُنشئ في {at}" },
  batchReportCloseReason: { en: "closed: {reason}", ar: "أُغلقت: {reason}" },
  batchReportEmpty: { en: "no items", ar: "لا عناصر" },
  batchReportDone: { en: "do" + "ne", ar: "منجز" },
  batchReportInReview: { en: "in review", ar: "قيد المراجعة" },
  batchReportWaiting: { en: "wait" + "ing", ar: "ينتظر" },
  batchReportFailed: { en: "fail" + "ed", ar: "فشل" },
  batchReportSkipped: { en: "skip" + "ped", ar: "تم تخطيه" },
  batchReportGrown: { en: "grown", ar: "نامية" },
  batchReportHeld: { en: "held", ar: "محجوزة" },
  batchTokens: { en: "{in}/{out} tokens", ar: "{in}/{out} رمزًا" },
  batchDepth: { en: "depth {n}", ar: "عمق {n}" },
  batchCommits: { en: "{n} commit(s)", ar: "{n} التزامًا" },
  answer: { en: "answer", ar: "أجب" },
  changeAnswer: { en: "change answer", ar: "غيّر الإجابة" },
  asked: { en: "asked:", ar: "سُئل:" },
  saveIdea: { en: "save idea", ar: "احفظ الفكرة" },
  newIdea: { en: "new idea", ar: "فكرة جديدة" },
  title: { en: "title", ar: "العنوان" },
  status: { en: "status", ar: "الحالة" },
  item: { en: "item", ar: "عنصر" },
  items: { en: "items", ar: "عناصر" },
  folders: { en: "folders", ar: "المجلدات" },
  folder: { en: "folder", ar: "مجلد" },
  unfiled: { en: "Unfiled", ar: "غير مقيد" },
  newFolder: { en: "new folder", ar: "مجلد جديد" },
  renameFolder: { en: "rename folder", ar: "أعد تسمية المجلد" },
  deleteFolder: { en: "delete folder", ar: "احذف المجلد" },
  folderName: { en: "folder name", ar: "اسم المجلد" },
  moveTo: { en: "Move to…", ar: "انقل إلى…" },
  moveSelected: { en: "move selected", ar: "انقل المحدد" },
  searchFolders: { en: "search folders…", ar: "ابحث في المجلدات…" },
  noFoldersYet: { en: "no folders yet — use new folder to make the first one", ar: "لا مجلدات بعد — استخدم مجلد جديد لإنشاء أول مجلد" },
  filedIn: { en: "Filed in", ar: "مقيد في" },
  partOf: { en: "Part of", ar: "جزء من" },
  undo: { en: "Undo", ar: "تراجع" },
  moveUndone: { en: "move undone", ar: "ألغي النقل" },
  selectForMove: { en: "select for folder move", ar: "اختر لنقل المجلد" },
  folderMoveHelp: { en: "Type to filter. Use the arrow keys. Press Enter to move. Press Escape to close.", ar: "اكتب للترشيح. استخدم مفاتيح الأسهم. اضغط Enter للنقل. اضغط Escape للإغلاق." },
  folderDeleteBody: { en: "Its items and subfolders move to {receiver}. No item is deleted.", ar: "تنتقل عناصره ومجلداته الفرعية إلى {receiver}. لا يُحذف أي عنصر." },
  folderMoveOne: { en: "moved {count} item(s) to {folder}", ar: "نُقل {count} عنصرًا إلى {folder}" },
  folderNoCommonSet: { en: "the selected items have no common folder set", ar: "العناصر المحددة لا تشترك في مجموعة مجلدات" },
  folderTypeNotAccepted: { en: "this folder set does not accept that item type", ar: "مجموعة المجلدات هذه لا تقبل نوع العنصر هذا" },
  folderMissingAfterDelete: { en: "delete kept no record of {count} item(s) — check the folder list", ar: "لم يحتفظ الحذف بسجل لـ {count} عنصرًا — افحص قائمة المجلدات" },
  folderDeleted: { en: "folder deleted — every item stayed filed", ar: "حُذف المجلد — بقي كل عنصر مقيدًا" },
  folderCreated: { en: "folder created", ar: "أُنشئ المجلد" },
  folderRenamed: { en: "folder renamed", ar: "أعيدت تسمية المجلد" },
  clearFolderFilter: { en: "clear folder filter", ar: "امسح مرشح المجلد" },
  newFolderIn: { en: "new folder in {name}", ar: "مجلد جديد في {name}" },
  renameFolderTitle: { en: "rename folder {name}", ar: "أعد تسمية المجلد {name}" },
  deleteFolderTitle: { en: "delete folder {name}?", ar: "هل تحذف المجلد {name}؟" },
  folderFilter: { en: "folder filter", ar: "مرشح المجلد" },
  when: { en: "when", ar: "متى" },
  verdict: { en: "verdict", ar: "الحكم" },
  reviewedBy: { en: "reviewed by", ar: "راجعه" },
  worker: { en: "worker", ar: "العامل" },
  model: { en: "model", ar: "النموذج" },
  models: { en: "model(s)", ar: "النماذج" },
  claims: { en: "claims", ar: "المطالبات" },
  rounds: { en: "rounds", ar: "الجولات" },
  bounces: { en: "bounces", ar: "الإرجاعات" },
  handoffs: { en: "handoffs", ar: "التسليمات" },
  chars: { en: "chars", ar: "أحرف" },
  charsIn: { en: "chars in", ar: "أحرف واردة" },
  charsOut: { en: "chars out", ar: "أحرف صادرة" },
  tool: { en: "tool", ar: "الأداة" },
  calls: { en: "calls", ar: "النداءات" },
  ok: { en: "ok", ar: "حسنًا" },
  issues: { en: "issues", ar: "مشكلات" },
  wrongOk: { en: "wrong ok", ar: "قبول خاطئ" },
  inbox: { en: "inbox", ar: "الوارد" },
  needsYou: { en: "Needs you", ar: "يحتاجك" },
  board: { en: "board", ar: "اللوحة" },
  team: { en: "team", ar: "الفريق" },
  plans: { en: "plans", ar: "الخطط" },
  ideas: { en: "ideas", ar: "الأفكار" },
  metrics: { en: "metrics", ar: "المقاييس" },
  archivePage: { en: "archive", ar: "الأرشيف" },
  domains: { en: "domains", ar: "المجالات" },
  graph: { en: "graph", ar: "الرسم" },
  sync: { en: "sync", ar: "المزامنة" },
  ops: { en: "ops", ar: "العمليات" },
  artifacts: { en: "artifacts", ar: "المنتجات" },
  diagrams: { en: "diagrams", ar: "الرسوم" },
  glossary: { en: "glossary", ar: "المسرد" },
  advice: { en: "advice", ar: "النصيحة" },
  memory: { en: "memory", ar: "الذاكرة" },
  discussions: { en: "discussions", ar: "النقاشات" },
  inboxZero: { en: "inbox zero — nothing needs you", ar: "الوارد صفر — لا شيء يحتاجك" },
  nothingInboxMatches: { en: "nothing in the inbox matches", ar: "لا شيء في الوارد يطابق" },
  acceptAll: { en: "accept all", ar: "اقبل الكل" },
  updated: { en: "updated", ar: "آخر تحديث" },
  decision: { en: "decision", ar: "قرار" },
  decisionDraft: { en: "approve this draft?", ar: "اعتمد هذه المسودة؟" },
  decisionQuestion: { en: "answer the question?", ar: "أجب عن السؤال؟" },
  decisionReview: { en: "accept the submitted work?", ar: "اقبل العمل المسلم؟" },
  decisionDrop: { en: "drop it or keep it?", ar: "احذفه أم أبقه؟" },
  adviceGroupReady: { en: "advice group ready", ar: "مجموعة نصيحة جاهزة" },
  planInProgress: { en: "plan in progress", ar: "خطة قيد التنفيذ" },
  everyDecisionWaiting: { en: "every decision that waits on you", ar: "كل قرار ينتظرك" },
  advisorRecommendations: { en: "the advisor's recommendations, one group per action", ar: "توصيات المستشار، مجموعة واحدة لكل إجراء" },
  plansWithWork: { en: "plans with work in flight", ar: "خطط عليها عمل جارٍ" },
  acceptEveryOk: { en: "accept every ok-reviewed submission in view — issues, needs_human and unreviewed stay", ar: "اقبل كل تسليم مقبول المراجعة في العرض؛ تبقى المشكلات وما يحتاج الإنسان وما لم يراجع" },
  orderRows: { en: "order rows inside each group", ar: "رتب الصفوف داخل كل مجموعة" },
  stalestFirst: { en: "every inbox item, stalest first — how long since it was last touched", ar: "كل عنصر في الوارد، الأقدم أولًا — المدة منذ آخر لمسة" },
  foldSection: { en: "fold the section", ar: "اطوِ القسم" },
  noSessions: { en: "no sessions", ar: "لا جلسات" },
  noLiveSessions: { en: "no live sessions — agents appear here when they say hello", ar: "لا جلسات حية — تظهر الوكلاء هنا عندما يبدأون" },
  waitingForEvents: { en: "waiting for events…", ar: "في انتظار الأحداث…" },
  sessions: { en: "sessions", ar: "الجلسات" },
  activity: { en: "activity", ar: "النشاط" },
  dispatch: { en: "dispatch", ar: "الإرسال" },
  reviewerSelection: { en: "Reviewer selection", ar: "اختيار المراجع" },
  reviewerConflict: { en: "reviewer", ar: "المراجع" },
  reviewerConflictTitle: { en: "select a reviewer — no configured reviewer is permitted and available", ar: "اختر مراجعًا — لا يوجد مراجع مهيأ مسموح به ومتاح" },
  reviewerCoderModel: { en: "coder model", ar: "نموذج المبرمج" },
  undeclaredModel: { en: "undeclared", ar: "غير معلن" },
  reviewerSelect: { en: "select reviewer", ar: "اختر المراجع" },
  reviewPersonally: { en: "review personally", ar: "راجع بنفسك" },
  reviewerSelectionSaved: { en: "reviewer selection recorded for {count} item(s)", ar: "سُجل اختيار المراجع لـ {count} عنصرًا" },
  humanPermittedReview: { en: "you permitted this reviewer", ar: "سمحت لهذا المراجع" },
  humanPermittedReviewTitle: { en: "selected by {by} at {at}", ar: "اختاره {by} في {at}" },
  summaryPipeline: { en: "summary — pipeline, health, sessions and activity", ar: "ملخص — خط المعالجة والصحة والجلسات والنشاط" },
  rawSessions: { en: "raw — sessions, dispatch and events", ar: "خام — الجلسات والإرسال والأحداث" },
  active: { en: "active:", ar: "نشط:" },
  matched: { en: "matched", ar: "مطابق" },
  noDispatchEvents: { en: "no dispatch events yet", ar: "لا أحداث إرسال بعد" },
  maxIssues: { en: "max issues", ar: "أقصى عدد للعمل" },
  oneIssueLess: { en: "one issue less", ar: "عمل واحد أقل" },
  oneIssueMore: { en: "one issue more", ar: "عمل واحد أكثر" },
  decreaseMaxIssues: { en: "decrease max issues", ar: "أنقص أقصى عدد للعمل" },
  increaseMaxIssues: { en: "increase max issues", ar: "زد أقصى عدد للعمل" },
  maxOnlineIssues: { en: "Max online issues", ar: "أقصى عدد للعمل المتزامن" },
  dispatchSelectorFilter: { en: "Dispatch selector filter", ar: "مرشح اختيار الإرسال" },
  stopNewStarts: { en: "stop new starts now", ar: "أوقف البدء الجديد الآن" },
  liftPause: { en: "lift the pause", ar: "ارفع الإيقاف المؤقت" },
  clearFilterNothing: { en: "clear filter — nothing new starts; running tasks finish", ar: "امسح المرشح — لا جديد يبدأ؛ المهام الجارية تنتهي" },
  reattachOrphaned: { en: "reattach orphaned agent processes", ar: "أعد ربط عمليات الوكلاء اليتيمة" },
  noAgentMatches: { en: "no agent or item matches", ar: "لا وكيل أو عنصر يطابق" },
  frontDeskDispatch: { en: "front desk · dispatch", ar: "المكتب الأمامي · الإرسال" },
  dispatchIs: { en: "dispatch is", ar: "الإرسال" },
  off: { en: "off", ar: "متوقف" },
  on: { en: "on", ar: "يعمل" },
  paused: { en: "paused", ar: "متوقف مؤقتًا" },
  ofIssuesLive: { en: "of issues live", ar: "من العمل الحي" },
  atDesk: { en: "at desk", ar: "على المكتب" },
  noEventsYet: { en: "no events yet", ar: "لا أحداث بعد" },
  inQueue: { en: "in queue", ar: "في الطابور" },
  yourDesk: { en: "your desk", ar: "مكتبك" },
  question: { en: "question", ar: "سؤال" },
  toAccept: { en: "to accept", ar: "للقبول" },
  runLog: { en: "run log", ar: "سجل التشغيل" },
  fetchNewestTail: { en: "fetch the newest tail", ar: "أحضر أحدث ذيل" },
  openItemNewTab: { en: "open the item page in a new tab", ar: "افتح صفحة العنصر في تبويب جديد" },
  openRunLog: { en: "open the run log", ar: "افتح سجل التشغيل" },
  stopThisRun: { en: "stop this run - kills the agent, the other children keep running", ar: "أوقف هذا التشغيل - يقتل الوكيل وتستمر العمليات الأخرى" },
  unblockTitle: { en: "unblock — let dispatch start it again", ar: "أزل الحجب — دع الإرسال يبدأه ثانية" },
  resetTitle: { en: "reset — clear tried/fix/failure memory", ar: "صفّر — امسح ذاكرة المحاولة والإصلاح والفشل" },
  blockTitle: { en: "block — keep it out of dispatch", ar: "احجب — أبعده عن الإرسال" },
  pushedTitle: { en: "pushed — press to unpush and take it off the dispatch queue", ar: "مدفوع — اضغط لإخراجه من طابور الإرسال" },
  showRestQueue: { en: "show the rest of the queue", ar: "أظهر بقية الطابور" },
  unackedMail: { en: "unacked mail for this session", ar: "بريد غير مقر ل هذه الجلسة" },
  tellAgentTitle: { en: "tell — send a message to this agent; it reads it with GET /agent/mail", ar: "أخبر — أرسل رسالة لهذا الوكيل؛ يقرأها باستخدام GET /agent/mail" },
  tellItemTitle: { en: "tell — send a message to an item this session holds", ar: "أخبر — أرسل رسالة إلى عنصر تحمله هذه الجلسة" },
  answerHere: { en: "answer here", ar: "أجب هنا" },
  acceptOrReject: { en: "accept or reject here", ar: "اقبل أو ارفض هنا" },
  aiReview: { en: "AI review:", ar: "مراجعة الذكاء الاصطناعي:" },
  waitsOnAcceptOff: { en: "waits on — accept is off until they land", ar: "ينتظر — القبول متوقف حتى تصل" },
  noUpdateRecorded: { en: "no update recorded", ar: "لا تحديث مسجل" },
  noneLeft: { en: "none left", ar: "لم يبق شيء" },
  problemsFound: { en: "problems found in this plan:", ar: "مشكلات وجدت في هذه الخطة:" },
  problemsOpenDone: { en: "problems open / done", ar: "مشكلات مفتوحة / منجزة" },
  problemFoundInPlan: { en: "problem found in this plan", ar: "مشكلة وجدت في هذه الخطة" },
  remove: { en: "remove", ar: "أزل" },
  openDependencyGraph: { en: "open the dependency graph", ar: "افتح رسم التبعيات" },
  clickFoldList: { en: "click to fold the list", ar: "انقر لطي القائمة" },
  clickListThem: { en: "click to list them", ar: "انقر لعرضها" },
  starBookmark: { en: "star — bookmark this task", ar: "نجمة — ضع هذه المهمة في الإشارات" },
  showOnlyStarred: { en: "show only starred", ar: "أظهر المميز بنجمة فقط" },
  starred: { en: "starred", ar: "مميز بنجمة" },
  foundProblems: { en: "Found problems", ar: "مشكلات موجودة" },
  deep: { en: "deep", ar: "عميق" },
  deepSearch: { en: "deep search", ar: "بحث عميق" },
  noHits: { en: "no hits", ar: "لا نتائج" },
  orderCards: { en: "order cards inside each column", ar: "رتب البطاقات داخل كل عمود" },
  captureThought: { en: "capture a thought as an idea — a source document an agent can plan from; lands as a draft", ar: "التقط فكرة كمصدر يمكن للوكيل التخطيط منه؛ تصل كمسودة" },
  archiveEveryDone: { en: "archive every done card shown (respects the search)", ar: "أرشف كل بطاقة منجزة ظاهرة (مع احترام البحث)" },
  keyTaskDependents: { en: "key task: dependents wait for its acceptance", ar: "مهمة أساسية: التوابع تنتظر قبولها" },
  verified: { en: "✓ verified", ar: "✓ متحقق" },
  everyCheckPassed: { en: "every check has a passed te verify result", ar: "كل فحص له نتيجة ناجحة من te verify" },
  archiveFinished: { en: "archive finished", ar: "أرشف المنتهي" },
  archiveEveryFinished: { en: "archive every done or dropped item in view", ar: "أرشف كل عنصر منجز أو مسقط في العرض" },
  noPlans: { en: "no plans", ar: "لا خطط" },
  donePlans: { en: "done plans", ar: "الخطط المنجزة" },
  expandAll: { en: "expand all", ar: "وسع الكل" },
  collapseAll: { en: "collapse all", ar: "اطوِ الكل" },
  noIdeas: { en: "no ideas", ar: "لا أفكار" },
  doneIdeas: { en: "done ideas", ar: "الأفكار المنجزة" },
  orderIdeas: { en: "order ideas", ar: "رتب الأفكار" },
  alsoFinishedIdeas: { en: "also show finished ideas", ar: "أظهر الأفكار المنتهية أيضًا" },
  alsoFinishedPlans: { en: "also show finished plans", ar: "أظهر الخطط المنتهية أيضًا" },
  orderPlans: { en: "order plans — roots and sub-plans", ar: "رتب الخطط — الجذور والخطط الفرعية" },
  approveDraft: { en: "approve this draft — it becomes ready for agents", ar: "اعتمد هذه المسودة — تصبح جاهزة للوكلاء" },
  approveIdea: { en: "approve this idea — it is triaged, agents may plan from it", ar: "اعتمد هذه الفكرة — تمت مراجعتها ويمكن للوكلاء التخطيط منها" },
  superseded: { en: "su"+"perseded", ar: "مستبدل" },
  noItems: { en: "no items", ar: "لا عناصر" },
  noMetricRows: { en: "no metric row matches", ar: "لا صف مقاييس يطابق" },
  noSubmissions: { en: "no submissions yet", ar: "لا تسليمات بعد" },
  noReviews: { en: "no reviews yet", ar: "لا مراجعات بعد" },
  noProtocolCounts: { en: "no protocol counts yet", ar: "لا عدادات بروتوكول بعد" },
  nothingArchived: { en: "nothing archived — use \"archive\" on an item page", ar: "لا شيء مؤرشف — استخدم \"أرشفة\" في صفحة العنصر" },
  archivedAgo: { en: "archived ago", ar: "أرشف منذ" },
  notes: { en: "Notes", ar: "الملاحظات" },
  thoughts: { en: "Thoughts", ar: "الخيارات الموزونة" },
  history: { en: "History", ar: "السجل" },
  dependencies: { en: "Dependencies", ar: "التبعيات" },
  noHistoryYet: { en: "no history yet", ar: "لا سجل بعد" },
  noNotesYet: { en: "no notes yet", ar: "لا ملاحظات بعد" },
  addNotePlaceholder: { en: "add a note — markdown welcome; Ctrl+Enter to save", ar: "أضف ملاحظة — ماركداون مرحب به؛ Ctrl+Enter للحفظ" },
  deleteThisNote: { en: "delete this note", ar: "احذف هذه الملاحظة" },
  simple: { en: "simple", ar: "مبسط" },
  why: { en: "why", ar: "لماذا" },
  archived: { en: "archived", ar: "مؤرشف" },
  from: { en: "from", ar: "من" },
  agentDetail: { en: "agent detail", ar: "تفاصيل الوكيل" },
  walkthroughReport: { en: "walkthrough, report, findings, evidence and log", ar: "الشرح والتقرير والنتائج والدليل والسجل" },
  summary: { en: "summary", ar: "الملخص" },
  what: { en: "what", ar: "ماذا" },
  how: { en: "how", ar: "كيف" },
  outsideScope: { en: "outside scope", ar: "خارج النطاق" },
  problem: { en: "problem", ar: "المشكلة" },
  recommendation: { en: "recommendation", ar: "التوصية" },
  sendBackCoder: { en: "Send back to coder", ar: "أعد إلى المبرمج" },
  createFollowUp: { en: "Create follow-up task", ar: "أنشئ مهمة متابعة" },
  hold: { en: "Hold", ar: "أوقف" },
  proposeDraft: { en: "propose as draft", ar: "اقترح كمسودة" },
  details: { en: "details", ar: "التفاصيل" },
  meta: { en: "meta", ar: "البيانات" },
  flaggedForDrop: { en: "flagged for drop", ar: "معلم للإسقاط" },
  by: { en: "by", ar: "بواسطة" },
  dismissFlag: { en: "dismiss the flag — the item stays", ar: "أخفِ العلامة — يبقى العنصر" },
  feature: { en: "fe"+"ature", ar: "الميزة" },
  completion: { en: "completion", ar: "الاكتمال" },
  unfinishedParts: { en: "unfinished parts", ar: "أجزاء غير منجزة" },
  openProblems: { en: "open problems", ar: "مشكلات مفتوحة" },
  nothingYet: { en: "nothing yet", ar: "لا شيء بعد" },
  relates: { en: "re"+"lates", ar: "يرتبط" },
  referencedBy: { en: "referenced by ←", ar: "← يشير إليه" },
  idea: { en: "id"+"ea", ar: "فكرة" },
  claim: { en: "claim", ar: "المطالبة" },
  sessionEnded: { en: "session ended", ar: "انتهت الجلسة" },
  source: { en: "source", ar: "المصدر" },
  unblocks: { en: "unblocks", ar: "يفك حجب" },
  latest: { en: "latest", ar: "الأحدث" },
  needsYourCall: { en: "needs your call", ar: "يحتاج قرارك" },
  stopAutoAccept: { en: "stop auto-accept", ar: "أوقف القبول التلقائي" },
  findings: { en: "findings", ar: "النتائج" },
  must: { en: "must", ar: "يجب" },
  target: { en: "target", ar: "الهدف" },
  delivery: { en: "delivery —", ar: "التسليم —" },
  digest: { en: "digest", ar: "الخلاصة" },
  shortMemory: { en: "the short memory of the finished work", ar: "الذاكرة القصيرة للعمل المنجز" },
  noSimpleText: { en: "no simple text yet", ar: "لا نص مبسط بعد" },
  agentWritesIt: { en: "— an agent writes it:", ar: "— يكتبه الوكيل:" },
  acceptMergeWork: { en: "accept — merge the work, the item becomes done", ar: "اقبل — ادمج العمل، يصبح العنصر منجزًا" },
  sendBackCoderTitle: { en: "send back to the coder — the issues verdict: a live holder keeps the claim and fixes, a dead holder's claim goes to ready", ar: "أعد إلى المبرمج — حكم المشكلات: الحامل الحي يبقي المطالبة ويصلح، ومطالبة الحامل الميت تصبح جاهزة" },
  proposeFollowUpTitle: { en: "propose a follow-up task that names this item in found_by", ar: "اقترح مهمة متابعة تسمي هذا العنصر في found_by" },
  holdReviewTitle: { en: "hold — park the review", ar: "أوقف — أركن المراجعة" },
  questionFrom: { en: "question", ar: "سؤال" },
  // TE-0715 — the simple task sheet's fixed phrases (approved order, TE-0713/D-0069)
  sheetPlaceDraft: { en: "{status}, waits for your approval", ar: "{status} — تنتظر اعتمادك" },
  sheetPlaceAsk: { en: "waits on you: one decision", ar: "تنتظرك: قرار واحد" },
  sheetPlaceReview: { en: "{status}, waits on your call", ar: "{status} — تنتظر قرارك" },
  sheetPlaceAuto: { en: "{status} — the daemon accepts {when} unless you stop it", ar: "{status} — يقبله الخادم {when} ما لم توقفه" },
  sheetPlaceReady: { en: "{status} — waits for an agent to claim it", ar: "{status} — تنتظر وكيلًا ليأخذها" },
  sheetPlaceHolder: { en: "{status} — {holder} holds it", ar: "{status} — {holder} يعمل عليه" },
  sheetPlaceOnHold: { en: "on {status}", ar: "موقوف" },
  sheetApproveAgent: { en: "Approve and an agent builds it{scope}. Refuse and nothing changes.", ar: "اعتمد ويبنيه الوكيل{scope}. ارفض ولا شيء يتغير." },
  sheetApprovePlain: { en: "Approve{scope}. Refuse and nothing changes.", ar: "اعتمد{scope}. ارفض ولا شيء يتغير." },
  sheetPaths: { en: "{count} path(s) in {repos}", ar: "{count} مسار في {repos}" },
  sheetResult: { en: "result", ar: "النتيجة" },
  sheetScope: { en: "scope", ar: "النطاق" },
  sheetChange: { en: "change", ar: "التغيير" },
  sheetGateChange: { en: "{from} on {fromDate} → {to} on {toDate}", ar: "{from} في {fromDate} ← {to} في {toDate}" },
  sheetGateLimited: { en: "this result covers {scope}; it is not a publish or deploy approval by itself", ar: "هذه النتيجة تغطي {scope}؛ ليست اعتماد نشر أو تثبيت بذاتها" },
  sheetGateSeparate: { en: "this result covers {scope}; {task} stays the separate release step", ar: "هذه النتيجة تغطي {scope}؛ يبقى {task} خطوة الإصدار المنفصلة" },
  sheetGateNotRelease: { en: "the gate record is not a green release claim — the latest verdict is undated, ambiguous or missing scope", ar: "سجل البوابة ليس ادعاء إصدار أخضر — الحكم الأخير بلا تاريخ أو غامض أو بلا نطاق" },
  sheetLimit: { en: "limit", ar: "الحد" },
  sheetRecommended: { en: "recommended", ar: "الموصى به" },
  sheetSendBack: { en: "send back", ar: "أعده" },
  sheetCheckPassed: { en: "{scope} check {name} passed", ar: "فحص {scope} {name} نجح" },
  sheetCheckFailed: { en: "{scope} check {name} failed{detail}", ar: "فحص {scope} {name} فشل{detail}" },
  sheetCheckNoResult: { en: "{scope} check {name} has no result", ar: "فحص {scope} {name} بلا نتيجة" },
  sheetScopeTask: { en: "task-level", ar: "على مستوى المهمة" },
  sheetScopeWorkspace: { en: "workspace", ar: "مساحة العمل" },
  sheetProof: { en: "proof", ar: "الدليل" },
  sheetProofLocal: { en: "{artifact} is readable on this machine", ar: "يمكن قراءة {artifact} على هذا الجهاز" },
  sheetProofMissingHere: { en: "{artifact} is recorded on {machine}; this machine cannot read it", ar: "سُجل {artifact} على {machine}؛ لا يستطيع هذا الجهاز قراءته" },
  sheetProofMissingLocal: { en: "{artifact} is recorded on this machine but is not readable", ar: "سُجل {artifact} على هذا الجهاز ولكن لا يمكن قراءته" },
  sheetProofUnknownLocation: { en: "{artifact} has unknown proof location", ar: "موقع دليل {artifact} غير معروف" },
  sheetProofNoArtifact: { en: "no recorded artifact", ar: "لا يوجد artifact مسجل" },
  sheetProofOtherHost: { en: "proof is recorded on {machine}; this machine cannot read it. A path in text is not verified proof.", ar: "سُجل الدليل على {machine}؛ لا يستطيع هذا الجهاز قراءته. المسار في النص ليس برهاناً متحققاً منه." },
  sheetProofUnknownHost: { en: "proof location is unknown. A path in text is not verified proof.", ar: "موقع الدليل غير معروف. المسار في النص ليس برهاناً متحققاً منه." },
  sheetProofPathOnly: { en: "a path in text is not verified proof", ar: "المسار في النص ليس برهاناً متحققاً منه" },
  sheetCheckStale: { en: "a check result is stale", ar: "نتيجة فحص قديمة" },
  sheetNoCommits: { en: "no commits", ar: "لا التزامات" },
  sheetNoCommitsHint: {
    en: "This submission has no commits. If no code change was intended, run te done {id} --ws {ws}. If a commit is missing, reject it.",
    ar: "هذا التسليم بلا التزامات. إن لم يُقصد تغيير شيفرة، شغّل te done {id} --ws {ws}. إن كان التزام مفقودًا، ارفضه.",
  },
  sheetNothingToDecide: { en: "Nothing to decide.", ar: "لا شيء لتقرره." },
  claimSessionEnded: { en: "the holder's session ended — another agent can claim-take it over, or release it", ar: "انتهت جلسة الحامل — يمكن لوكيل آخر أخذ المطالبة أو تحريرها" },
  autoAcceptText: { en: "autonomy: solo — the daemon accepts (local merge, no push) unless you accept, reject or stop it", ar: "استقلالية: منفرد — يقبل الخادم (دمج محلي بلا دفع) إلا إذا قبلت أو رفضت أو أوقفته" },
  keepSubmission: { en: "keep this submission for your own accept/reject (a resubmit re-arms it)", ar: "احتفظ بهذا التسليم لقرارك أنت (إعادة التسليم تعيد تفعيله)" },
  reviewReport: { en: "report — the reviewer's full notes", ar: "التقرير — ملاحظات المراجع الكاملة" },
  verifyResults: { en: "— te verify results; every check passed at the recorded commit", ar: "— نتائج te verify؛ كل فحص نجح عند الالتزام المسجل" },
  deployedByOps: { en: "deployed by ops", ar: "نشرته العمليات" },
  deployedByOpsText: { en: "— a job recorded this task's commit at its start", ar: "— سجلت مهمة هذا الالتزام عند بدئها" },
  lastReviewChecklist: { en: "— the last review's checklist; each", ar: "— قائمة فحص آخر مراجعة؛ كل" },
  needsDoneSkipped: { en: "needs done or skipped on the next submit", ar: "يحتاج إنجازًا أو تخطيًا في التسليم التالي" },
  formattedOrMarkdown: { en: "switch between formatted text and the markdown source", ar: "بدل بين النص المنسق ومصدر ماركداون" },
  notesKept: { en: "— kept in the task file's ## Notes, agents see them too", ar: "— محفوظة في قسم ## Notes بملف المهمة، ويراها الوكلاء أيضًا" },
  thoughtsKept: { en: "— options the agents weighed; rejected ones keep their reason", ar: "— خيارات وازنها الوكلاء؛ المرفوضة تحتفظ بسببها" },
  historyNewest: { en: "— newest first, notes and reasons", ar: "— الأحدث أولًا، الملاحظات والأسباب" },
  dependenciesWhat: { en: "— what this task waits on", ar: "— ما تنتظره هذه المهمة" },
  simpleFullTitle: { en: "simple — the human layer first, agent detail folded · full — everything expanded", ar: "مبسط — طبقة الإنسان أولًا مع طي تفاصيل الوكيل · كامل — كل شيء موسع" },
  whoSetValue: { en: "who set this value, when, and on what basis", ar: "من كتب هذه القيمة، ومتى، وعلى أي أساس" },
  openRawFile: { en: "open the raw file", ar: "افتح الملف الخام" },
  sensitiveReveal: { en: "sensitive — click to reveal", ar: "حساس — انقر للإظهار" },
  noWeighedOptions: { en: "no weighed options recorded yet — an agent calls think to record one", ar: "لا خيارات موزونة مسجلة بعد — يستدعي الوكيل think لتسجيل واحد" },
  domainLessons: { en: "lessons agents shared for this domain", ar: "دروس شاركها الوكلاء لهذا المجال" },
  deleteThisLesson: { en: "delete this lesson", ar: "احذف هذا الدرس" },
  suggestedTags: { en: "Suggested tags", ar: "وسوم مقترحة" },
  toggleAll: { en: "toggle all", ar: "بدل الكل" },
  applySelected: { en: "apply selected", ar: "طبق المحدد" },
  nothingToSuggest: { en: "nothing to suggest — add keywords to domains first", ar: "لا شيء للاقتراح — أضف كلمات مفتاحية للمجالات أولًا" },
  allStatuses: { en: "all statuses", ar: "كل الحالات" },
  allDomains: { en: "all domains", ar: "كل المجالات" },
  allNodes: { en: "all nodes", ar: "كل العقد" },
  linked: { en: "+ linked", ar: "+ مرتبط" },
  zoomOut: { en: "zoom out", ar: "صغّر" },
  resetZoom: { en: "reset zoom", ar: "أعد الضبط" },
  zoomIn: { en: "zoom in", ar: "كبّر" },
  mermaidSource: { en: "mermaid source", ar: "مصدر mermaid" },
  match: { en: "match", ar: "مطابقة" },
  drafts: { en: "drafts", ar: "مسودات" },
  noGlossaryMatch: { en: "no glossary entry matches", ar: "لا مدخل مسرد يطابق" },
  seeAlso: { en: "· see also", ar: "· انظر أيضًا" },
  noAdviceYet: { en: "no advice yet", ar: "لا نصيحة بعد" },
  acceptMerge: { en: "accept + merge", ar: "اقبل وادمج" },
  theWork: { en: "the work", ar: "العمل" },
  acceptEffectMerge: { en: "accept merges {resources} locally and closes the record — accept does not push", ar: "القبول يدمج {resources} محليًا ويغلق السجل — القبول لا يدفع" },
  acceptEffectRecord: { en: "accept closes the record; no merge is recorded — accept does not push", ar: "القبول يغلق السجل؛ لا يوجد دمج مسجل — القبول لا يدفع" },
  acceptEffectAlready: { en: "accept closes the record; {resources} is already merged locally — accept does not push", ar: "القبول يغلق السجل؛ {resources} مندمج محليًا بالفعل — القبول لا يدفع" },
  acceptEffectMissing: { en: "accept cannot close the record until the work branch is found — accept does not push", ar: "لا يمكن للقبول إغلاق السجل حتى يوجد فرع العمل — القبول لا يدفع" },
  acceptEffectBlocked: { en: "accept cannot close the record while the merge of {resources} is blocked — accept does not push", ar: "لا يمكن للقبول إغلاق السجل بينما دمج {resources} محجوب — القبول لا يدفع" },
  lesson: { en: "lesson:", ar: "درس:" },
  riskRead: { en: "the advisor's risk read", ar: "قراءة المستشار للمخاطر" },
  advisedAnswer: { en: "the advised answer", ar: "الإجابة المقترحة" },
  domainCoherence: { en: "domain coherence", ar: "ترابط المجالات" },
  domainHeat: { en: "domain heat", ar: "حرارة المجالات" },
  hideUnlinked: { en: "hide unlinked", ar: "أخفِ غير المرتبط" },
  cold: { en: "cold", ar: "بارد" },
  hot: { en: "hot", ar: "حار" },
  heat: { en: "heat", ar: "الحرارة" },
  score: { en: "score", ar: "النقاط" },
  whatIsHot: { en: "what is hot", ar: "ما النشط" },
  noArtifacts: { en: "no artifacts", ar: "لا منتجات" },
  artViewerExternal: { en: "external tool {tool} — declared by the pack; it is not launched here", ar: "أداة خارجية {tool} — أعلنها الحزمة؛ لا تُشغَّل هنا" },
  artViewerMcp: { en: "MCP integration {target} — declared by the pack; it is not invoked here", ar: "تكامل MCP {target} — أعلنته الحزمة؛ لا يُستدعى هنا" },
  artViewerFile: { en: "no viewer declared for this format — the file reference stays usable", ar: "لا عارض مُعلن لهذا التنسيق — يبقى مرجع الملف صالحًا" },
  artOpenFile: { en: "open file", ar: "افتح الملف" },
  artInteractiveRun: { en: "Run", ar: "شغّل" },
  artInteractiveSafety: { en: "Scripts and forms can run inside this frame. The page cannot use the network directly, read TeamEngage data, or control the board. It can still navigate this frame to an external address, and data can leave that way.", ar: "يمكن تشغيل السكربتات والنماذج داخل هذا الإطار. لا تستطيع الصفحة استخدام الشبكة مباشرة أو قراءة بيانات TeamEngage أو التحكم في اللوحة. ما زال بإمكانها تغيير عنوان هذا الإطار إلى عنوان خارجي، ويمكن أن تخرج البيانات بهذه الطريقة." },
  artInteractiveApproval: { en: "approval", ar: "الاعتماد" },
  artInteractiveApproved: { en: "approved for this file version", ar: "معتمد لهذه النسخة من الملف" },
  artInteractiveNotApproved: { en: "not approved for this file version", ar: "غير معتمد لهذه النسخة من الملف" },
  artInteractiveFirstRun: { en: "The first Run approves this exact file version.", ar: "أول تشغيل يعتمد هذه النسخة نفسها من الملف." },
  artInteractiveChanged: { en: "The file changed. Check the new version before you approve it.", ar: "تغير الملف. راجع النسخة الجديدة قبل اعتمادها." },
  allProjects: { en: "all projects", ar: "كل المشاريع" },
  noDomainMatches: { en: "no domain matches", ar: "لا مجال يطابق" },
  noDomainsYet: { en: "no domains yet — add one, or type one on an item page", ar: "لا مجالات بعد — أضف واحدًا أو اكتب واحدًا في صفحة عنصر" },
  renameMerge: { en: "rename / merge", ar: "أعد التسمية / ادمج" },
  suggestTagsKeywords: { en: "suggest tags from keywords", ar: "اقترح وسومًا من الكلمات المفتاحية" },
  description: { en: "description", ar: "الوصف" },
  keywordsSuggestions: { en: "keywords (for suggestions)", ar: "الكلمات المفتاحية (للاقتراحات)" },
  lessons: { en: "lessons", ar: "الدروس" },
  addEllipsis: { en: "add…", ar: "أضف…" },
  pickColour: { en: "pick a colour for #", ar: "اختر لونًا لـ #" },
  resetAutomaticColour: { en: "reset to the automatic colour", ar: "أعد إلى اللون التلقائي" },
  workspace: { en: "workspace", ar: "مساحة العمل" },
  toggleTheme: { en: "toggle theme", ar: "بدل السمة" },
  hideMovesMenu: { en: "hide — moves to the ⋯ menu", ar: "أخفِ — ينتقل إلى قائمة ⋯" },
  morePages: { en: "more pages — a row's ← puts it back in the bar", ar: "صفحات أكثر — سهم ← في الصف يعيدها إلى الشريط" },
  showTopBar: { en: "show in the top bar", ar: "أظهر في الشريط العلوي" },
  testEnvironment: { en: "TEST ENVIRONMENT — fake tasks, nothing here is real", ar: "بيئة اختبار — مهام وهمية، لا شيء هنا حقيقي" },
  sessionExpired: { en: "session expired — the daemon has a different token; reopen the UI with `te ui`", ar: "انتهت الجلسة — للخادم رمز مختلف؛ أعد فتح الواجهة باستخدام `te ui`" },
  filterAgentItemTitle: { en: "filter agent / item / title…", ar: "رشح وكيلًا / عنصرًا / عنوانًا…" },
  searchIdTitleText: { en: "search id, title, text… · @agent #domain is:flag", ar: "ابحث في المعرّف والعنوان والنص… · @agent #domain is:flag" },
  searchIdTitleFile: { en: "search id, title, file… · @agent #domain is:flag", ar: "ابحث في المعرّف والعنوان والملف… · @agent #domain is:flag" },
  searchPlansTasks: { en: "search plans and their tasks… · @agent #domain is:flag", ar: "ابحث في الخطط ومهامها… · @agent #domain is:flag" },
  searchIdeasItems: { en: "search ideas and their items…", ar: "ابحث في الأفكار وعناصرها…" },
  searchIdTitleProjectFile: { en: "search id, title, project, file…", ar: "ابحث في المعرّف والعنوان والمشروع والملف…" },
  searchIdTitleProjectDomain: { en: "search id, title, project, file, #domain…", ar: "ابحث في المعرّف والعنوان والمشروع والملف و#domain…" },
  filterTableRows: { en: "filter table rows…", ar: "رشح صفوف الجدول…" },
  filterDomains: { en: "filter domains…", ar: "رشح المجالات…" },
  newDomain: { en: "new domain", ar: "مجال جديد" },
  answerPlaceholder: { en: "answer…", ar: "الإجابة…" },
  messageHolder: { en: "message for the holder…", ar: "رسالة للحامل…" },
  addDomain: { en: "add domain", ar: "أضف مجالًا" },
  followUpTaskFor: { en: "follow-up task for", ar: "مهمة متابعة لـ" },
  whatToDoSummary: { en: "what to do (becomes the task's ## Summary)", ar: "ما العمل (يصبح قسم ## Summary في المهمة)" },
  commaIdsEmptyNothing: { en: "comma-separated ids (empty = nothing)", ar: "معرّفات مفصولة بفواصل (فارغ = لا شيء)" },
  featureItemId: { en: "feature item id (empty clears)", ar: "معرّف عنصر الميزة (الفراغ يمسح)" },
  reasonOptional: { en: "reason (optional)", ar: "السبب (اختياري)" },
  noteForCoder: { en: "note for the coder (optional)", ar: "ملاحظة للمبرمج (اختياري)" },
  example2h1d: { en: "for example 2h or +1d", ar: "مثال: 2h أو +1d" },
  couldNotLoadItem: { en: "could not load the item", ar: "تعذر تحميل العنصر" },
  blockedDepsNotDone: { en: "blocked — dependencies are not done", ar: "محجوب — التبعيات لم تنجز" },
  acceptMergeClaim: { en: "accept — merge the claim's worktrees", ar: "اقبل — ادمج أشجار عمل المطالبة" },
  acceptMergeConfirm: { en: "the claim's worktrees merge into the task repo(s) and the item becomes done — the merges cannot be undone from here.", ar: "تندمج أشجار عمل المطالبة في مستودعات المهام ويصبح العنصر منجزًا — لا يمكن التراجع عن الدمج من هنا." },
  allClear: { en: "all clear", ar: "كل شيء سليم" },
  emptyLog: { en: "(empty log)", ar: "(السجل فارغ)" },
  byYou: { en: " · by you", ar: " · بواسطتك" },
  idleDash: { en: "idle — ", ar: "خامل — " },
  workPicks: { en: "work picks", ar: "التقاطات العمل" },
  reviewFixPicks: { en: "review + fix picks", ar: "التقاطات المراجعة والإصلاح" },
  resumeTakeoverPicks: { en: "resume + takeover picks", ar: "التقاطات الاستئناف والاستلام" },
  inProgressLabel: { en: "in progress", ar: "قيد التنفيذ" },
  inReviewLabel: { en: "in review", ar: "قيد المراجعة" },
  done7d: { en: "done · 7d", ar: "منجز · 7 أيام" },
  acceptRate: { en: "accept rate", ar: "معدل القبول" },
  acceptRateTitle: { en: "done / (done + rejects), last 7 days", ar: "المنجز / (المنجز + المرفوض)، آخر 7 أيام" },
  attemptsTask: { en: "attempts / task", ar: "المحاولات / المهمة" },
  claimsItemsTitle: { en: "claims / items, last 7 days", ar: "المطالبات / العناصر، آخر 7 أيام" },
  reviewIssues: { en: "review issues", ar: "مشكلات المراجعة" },
  bouncesReviewRounds: { en: "bounces / review rounds, last 7 days", ar: "الإرجاعات / جولات المراجعة، آخر 7 أيام" },
  submitAccept: { en: "submit → accept", ar: "التسليم → القبول" },
  medianSubmitAccept: { en: "median submit-to-accept, last 7 days", ar: "متوسط زمن التسليم إلى القبول، آخر 7 أيام" },
  zeroMatchedStandby: { en: "0 matched — standby", ar: "0 مطابق — استعداد" },
  zeroMatched: { en: "0 matched", ar: "0 مطابق" },
  maxIssuesInteger: { en: "max issues must be an integer >= 1", ar: "يجب أن يكون أقصى عدد للعمل عددًا صحيحًا >= 1" },
  dispatchNeedsFilter: { en: "dispatch does not start without a filter — type a selector or * first", ar: "لا يبدأ الإرسال بلا مرشح — اكتب محددًا أو * أولًا" },
  pauseReason: { en: "pause dispatch — reason (optional):", ar: "أوقف الإرسال مؤقتًا — السبب (اختياري):" },
  stopRunningChildren: { en: "also stop the running children?", ar: "هل توقف العمليات الجارية أيضًا؟" },
  pauseStopsStarts: { en: "pause stops new starts — stopping kills the agent sessions dispatch already started.", ar: "الإيقاف المؤقت يوقف البدء الجديد — الإيقاف يقتل جلسات الوكلاء التي بدأها الإرسال." },
  blockNeedsReason: { en: "a block needs a reason — nothing was sent", ar: "الحجب يحتاج سببًا — لم يُرسل شيء" },
  runningAgentKilled: { en: "the running agent is killed and its session closed - dispatch marks the item tried at this version so it does not restart on its own.", ar: "يُقتل الوكيل الجاري وتُغلق جلسته - يسجل الإرسال العنصر كمجرب في هذه النسخة حتى لا يعيد تشغيله وحده." },
  restartDaemon: { en: "restart the daemon?", ar: "هل تعيد تشغيل الخادم؟" },
  restartDaemonBody: { en: "restarts the daemon; running agents keep working", ar: "يعيد تشغيل الخادم؛ تستمر الوكلاء الجارية في العمل" },
  daemonRestarting: { en: "the daemon is restarting — the page reloads when it answers", ar: "يعاد تشغيل الخادم — تُعاد تحميل الصفحة عندما يجيب" },
  daemonNotBack: { en: "the daemon did not come back — reload the page by hand", ar: "لم يعد الخادم — أعد تحميل الصفحة يدويًا" },
  checkingDaemonService: { en: "checking the daemon's service…", ar: "جارٍ فحص خدمة الخادم…" },
  needsYourCallSuffix: { en: " — needs your call", ar: " — يحتاج قرارك" },
  noAiReviewYet: { en: "no AI review yet", ar: "لا مراجعة ذكاء اصطناعي بعد" },
  peerQuestions: { en: "Peer questions", ar: "أسئلة الأقران" },
  trustRules: { en: "Trust rules", ar: "قواعد الثقة" },
  turnRuleOn: { en: "turn this rule on?", ar: "هل تشغل هذه القاعدة؟" },
  turnOn: { en: "turn on", ar: "شغّل" },
  turnOff: { en: "turn off", ar: "أوقف" },
  daemonStopsApplying: { en: "the daemon stops applying it — the suggestion can return when the run doubles.", ar: "يتوقف الخادم عن تطبيقها — يمكن أن يعود الاقتراح عندما يتضاعف التشغيل." },
  releaseClaim: { en: "release the claim", ar: "حرر المطالبة" },
  rejectReason: { en: "reject reason", ar: "سبب الرفض" },
  dropFlags: { en: "Drop flags", ar: "علامات الإسقاط" },
  createDecisionRecord: { en: "create the decision record — it names the discussion", ar: "أنشئ سجل القرار — يسمي النقاش" },
  decisionRecord: { en: "a decision record", ar: "سجل قرار" },
  fileFullCap: { en: "is the file full (over the cap)?", ar: "هل الملف ممتلئ (فوق الحد)؟" },
  lineLessonReplaces: { en: "line number the new lesson replaces — empty = just append", ar: "رقم السطر الذي يستبدله الدرس الجديد — فارغ = إلحاق فقط" },
  dropLineNumber: { en: "drop must be a line number (1 or more)", ar: "يجب أن يكون الحذف رقم سطر (1 أو أكثر)" },
  orphanDecisions: { en: "Orphan decisions", ar: "قرارات بلا متابعة" },
  alreadyDone: { en: "already done", ar: "منجز سلفًا" },
  dropReason: { en: "drop reason", ar: "سبب الإسقاط" },
  waitsForYou: { en: "Waits for you", ar: "ينتظرك" },
  enterOpensIt: { en: " — Enter opens it", ar: " — Enter يفتحه" },
  onlyStarredCards: { en: "only starred cards", ar: "البطاقات المميزة بنجمة فقط" },
  agentHoldsClaim: { en: "an agent holds a claim", ar: "وكيل يحمل مطالبة" },
  nobodyHoldsIt: { en: "nobody holds it", ar: "لا أحد يحملها" },
  waitingDependencies: { en: "waiting on dependencies", ar: "ينتظر التبعيات" },
  aiReviewApproved: { en: "AI review approved", ar: "مراجعة الذكاء الاصطناعي مقبولة" },
  aiReviewIssues: { en: "AI review flagged issues", ar: "مراجعة الذكاء الاصطناعي أشارت إلى مشكلات" },
  maxAttemptsHoldStale: { en: "at max attempts, on hold, or a stale claim", ar: "عند أقصى محاولات، أو متوقف، أو مطالبة قديمة" },
  onlyAiApproved: { en: "only AI-approved — click for AI-flagged", ar: "المقبول ذكائيًا فقط — انقر للمشار إليه" },
  onlyAiFlagged: { en: "only AI-flagged — click to show all", ar: "المشار إليه ذكائيًا فقط — انقر لإظهار الكل" },
  aiReviewFilter: { en: "AI review filter — click for approved only", ar: "مرشح المراجعة الذكية — انقر للمقبول فقط" },
  showingOnlyFound: { en: "showing only found problems — click to clear", ar: "يظهر فقط المشكلات الموجودة — انقر للمسح" },
  showOnlyFound: { en: "show only found problems: items linked by found_by/found_here and bug tasks inside plans", ar: "أظهر المشكلات الموجودة فقط: العناصر المرتبطة بـ found_by/found_here ومهام الأخطاء داخل الخطط" },
  searchMatchedOnly: { en: " (search-matched only)", ar: " (المطابق للبحث فقط)" },
  oneShotReviewAdmits: { en: "a one-shot review pick admits it past the filter; the spawned review clears the flag", ar: "التقاط مراجعة واحد يمرره عبر المرشح؛ المراجعة المتولدة تمسح العلامة" },
  workPickAdmits: { en: "a work pick admits it past the filter until a claim clears it", ar: "التقاط عمل يمرره عبر المرشح حتى تمسحه مطالبة" },
  flaggedYourCall: { en: "flagged for your call — never auto-accepted", ar: "معلم لقرارك — لا يقبل تلقائيًا أبدًا" },
  totalItems: { en: "total items", ar: "كل العناصر" },
  itemsWithEvents: { en: "items with events", ar: "عناصر لها أحداث" },
  totalDone: { en: "total done", ar: "كل المنجز" },
  acceptedItems: { en: "accepted items", ar: "عناصر مقبولة" },
  releaseClaimWorkKept: { en: "release the claim — work is kept, the item goes back to ready", ar: "حرر المطالبة — يبقى العمل ويعود العنصر إلى جاهز" },
  claimReleasePhase: { en: "a claim can only be released while work is in progress or waiting", ar: "لا يمكن تحرير المطالبة إلا أثناء تنفيذ العمل أو انتظاره" },
  forHuman: { en: "for the human", ar: "للإنسان" },
  deleteThisNoteQ: { en: "delete this note?", ar: "هل تحذف هذه الملاحظة؟" },
  addNote: { en: "add note", ar: "أضف ملاحظة" },
  discFile: { en: "DISC file", ar: "ملف DISC" },
  taskFile: { en: "task file", ar: "ملف المهمة" },
  deleteReason: { en: "delete reason", ar: "سبب الحذف" },
  starBookmarkItem: { en: "star — bookmark this item", ar: "نجمة — ضع هذا العنصر في الإشارات" },
  openPlanGraph: { en: "open this plan's dependency graph", ar: "افتح رسم تبعيات هذه الخطة" },
  openGraphAround: { en: "open the graph around this item — itself plus everything linked to it", ar: "افتح الرسم حول هذا العنصر — نفسه وكل ما يرتبط به" },
  deleteClaimHolds: { en: "delete — the claim holds it; release the claim first", ar: "احذف — المطالبة تحمله؛ حرر المطالبة أولًا" },
  sensitiveClickReveal: { en: " — sensitive (click to reveal)", ar: " — حساس (انقر للإظهار)" },
  taskNeedsDomain: { en: "a task needs at least one domain", ar: "تحتاج المهمة إلى مجال واحد على الأقل" },
  atAcceptance: { en: "at acceptance", ar: "عند القبول" },
  atReview: { en: "at review", ar: "عند المراجعة" },
  onlyAfterAcceptance: { en: "🔑 only after acceptance", ar: "🔑 فقط بعد القبول" },
  archivedSuffix: { en: " · archived", ar: " · مؤرشف" },
  missingSuffix: { en: " (MISSING)", ar: " (مفقود)" },
  movedSuffix: { en: " (moved)", ar: " (منقول)" },
  advisoryAcceptYours: { en: "advisory, the accept is still yours", ar: "استشاري، القبول ما زال لك" },
  notAllChecksPassed: { en: " (not all checks passed)", ar: " (لم تنجح كل الفحوص)" },
  resultStaleVerify: { en: " · a result is stale — run te verify again", ar: " · نتيجة قديمة — شغل te verify ثانية" },
  answerThisQuestion: { en: "answer this question", ar: "أجب عن هذا السؤال" },
  change: { en: "change", ar: "غيّر" },
  sendThisMessage: { en: "send this message", ar: "أرسل هذه الرسالة" },
  send: { en: "send", ar: "أرسل" },
  tasks: { en: "tasks", ar: "المهام" },
  stop: { en: "stop", ar: "أوقف" },
  attention: { en: "Attention", ar: "انتباه" },
  questions: { en: "Questions", ar: "الأسئلة" },
  conflicts: { en: "Conflicts", ar: "التعارضات" },
  review: { en: "Review", ar: "المراجعة" },
  drop: { en: "drop", ar: "أسقط" },
  promotions: { en: "Promotions", ar: "الترقيات" },
  write: { en: "write", ar: "اكتب" },
  finished: { en: "Finished", ar: "المنتهية" },
  stuck: { en: "Stuck", ar: "العالقة" },
  agents: { en: "agents", ar: "الوكلاء" },
  flags: { en: "flags", ar: "العلامات" },
  existingDomainMerges: { en: "an existing domain name merges into it", ar: "اسم مجال موجود يدمج فيه" },
  merge: { en: "merge", ar: "ادمج" },
  stashPullUnstash: { en: "stash → pull → unstash", ar: "خبئ → اسحب → أعد" },
  pull: { en: "pull", ar: "اسحب" },
  commitPush: { en: "commit & push", ar: "التزم وادفع" },
  writeNoteFirst: { en: "write a note first", ar: "اكتب ملاحظة أولًا" },
  newMachineId: { en: "new machine id (letters, digits, -)", ar: "معرّف الجهاز الجديد (أحرف، أرقام، -)" },
  reachable: { en: "reachable", ar: "يمكن الوصول إليه" },
  cursorCancelled: { en: "The cursor step is cancelled and the target lock is released.", ar: "تُلغى خطوة المؤشر ويُحرر قفل الهدف." },
  abort: { en: "abort", ar: "أجهض" },
  selectApplyEsc: { en: "↑↓ select · ↩ apply · esc dismiss", ar: "↑↓ اختر · ↩ طبق · esc أخفِ" },
  changedMark: { en: "(changed)", ar: "(غُيّر)" },
  ago: { en: "ago", ar: "منذ" },
  agoDot: { en: "· ago", ar: "· منذ" },
  agoDash: { en: "ago —", ar: "منذ —" },
  seenAgo: { en: "seen ago", ar: "شوهد منذ" },
  risk: { en: "risk", ar: "المخاطرة" },
  morePlus: { en: "+ more", ar: "+ المزيد" },
  more: { en: "more", ar: "المزيد" },
  matchedDot: { en: "matched ·", ar: "مطابق ·" },
  matchedColon: { en: "matched :", ar: "مطابق:" },
  questionDot: { en: "question ·", ar: "سؤال ·" },
  planSubtree: { en: "a plan subtree", ar: "شجرة خطة فرعية" },
  unpushQueue: { en: "unpush — take it off the dispatch queue", ar: "أخرج من الدفع — أبعده عن طابور الإرسال" },
  sessionsDispatch: { en: "session(s) · · dispatch", ar: "جلسة/جلسات · · الإرسال" },
  pushedColon: { en: "· pushed:", ar: "· مدفوع:" },
  activeSlash: { en: "/ active", ar: "/ نشط" },
  idleColon: { en: "idle:", ar: "خامل:" },
  clearReminder: { en: "clear this reminder", ar: "امسح هذا التذكير" },
  moveReminderForward: { en: "move this reminder forward", ar: "أجل هذا التذكير" },
  snooze: { en: "snooze", ar: "أجل" },
  reminderDot: { en: "· reminder — ·", ar: "· تذكير — ·" },
  askedBy: { en: "· — asked by", ar: "· — سأله" },
  peerAnswers: { en: "ago — a peer answers, or it comes to you", ar: "منذ — يجيب زميل، أو يأتي إليك" },
  hideSuggestion: { en: "hide the suggestion until the run doubles", ar: "أخفِ الاقتراح حتى يتضاعف التشغيل" },
  notNow: { en: "not now", ar: "ليس الآن" },
  ruleStaysOn: { en: "the rule stays on — the card goes away", ar: "تبقى القاعدة مشغلة — تختفي البطاقة" },
  keep: { en: "keep", ar: "أبقِ" },
  removeRuleWorkspace: { en: "remove the rule from workspace.yaml", ar: "أزل القاعدة من workspace.yaml" },
  workspaceCard: { en: "a workspace-level card, not an item", ar: "بطاقة على مستوى مساحة العمل، ليست عنصرًا" },
  trust: { en: "trust", ar: "ثقة" },
  heldBySince: { en: "· held by @ since", ar: "· يحمله @ منذ" },
  rejectReleaseTitle: { en: "reject & release — frees the claim → ready for another agent (the branch is kept)", ar: "أعد وحرر — يحرر المطالبة ← جاهزة لوكيل آخر (يبقى الفرع)" },
  rejectRelease: { en: "reject+release", ar: "أعد+حرر" },
  dropFlagReason: { en: "drop it — the flag's reason is used", ar: "أسقطه — يستخدم سبب العلامة" },
  keepDismissFlag: { en: "keep it — dismiss the flag", ar: "أبقه — أخفِ العلامة" },
  flaggedBy: { en: "flagged by", ar: "أعلمه" },
  promotedBy: { en: "· — \"\" — promoted by", ar: "· — \"\" — رقّاه" },
  rejectNothingWritten: { en: "reject — nothing is written", ar: "أعد — لا يكتب شيء" },
  lessonOfferedBy: { en: "· lesson — offered by", ar: "· درس — عرضه" },
  writeLessonFile: { en: "write it into lessons/.md", ar: "اكتبه في lessons/.md" },
  guidelineSameLesson: { en: "· guideline — the same lesson appeared times", ar: "· إرشاد — ظهر الدرس نفسه مرات" },
  writeGuidelineFile: { en: "write guidelines/<slug>.guideline.md in state proposed — you activate it as usual", ar: "اكتب guidelines/<slug>.guideline.md في حالة مقترح — فعله كالمعتاد" },
  writeGuideline: { en: "write guideline", ar: "اكتب إرشادًا" },
  dismissNothingWritten: { en: "dismiss — nothing is written and the suggestion does not return", ar: "أخفِ — لا يكتب شيء ولا يعود الاقتراح" },
  noFollowThrough: { en: "· you picked \"\" → — no follow-through recorded", ar: "· اخترت \"\" ← — لا متابعة مسجلة" },
  followThroughDone: { en: "the follow-through is done — the decision leaves this list", ar: "اكتملت المتابعة — يغادر القرار هذه القائمة" },
  processed: { en: "processed", ar: "عولج" },
  of: { en: "of", ar: "من" },
  claimed: { en: "claimed", ar: "محمولة" },
  unclaimed: { en: "unclaimed", ar: "غير محمولة" },
  sourceDocument: { en: "a source document — ask an agent to plan from it later; it is never claimed", ar: "وثيقة مصدر — اطلب من وكيل أن يخطط منها لاحقًا؛ لا تُطالب أبدًا" },
  thoughtMarkdown: { en: "the thought — markdown (becomes the idea file's ## Summary)", ar: "الفكرة — ماركداون (تصبح قسم ## Summary في ملف الفكرة)" },
  showOnlyDomain: { en: "show only # (click again to clear)", ar: "أظهر # فقط (انقر ثانية للمسح)" },
  deepSearchTitle: { en: "deep search — match words inside finished items, decisions and lessons (searches the whole bank, not just these cards)", ar: "بحث عميق — طابق الكلمات داخل العناصر والقرارات والدروس المنتهية (يبحث في البنك كله، لا هذه البطاقات فقط)" },
  untagged: { en: "untagged", ar: "بلا وسم" },
  until: { en: "until", ar: "حتى" },
  overlap: { en: "overlap", ar: "تداخل" },
  partsFinished: { en: "/ parts finished", ar: "/ أجزاء منجزة" },
  dependsOn: { en: "depends on", ar: "يعتمد على" },
  ofPlans: { en: "of plan(s)", ar: "من الخطط" },
  newerIdeaSupersedes: { en: "a newer idea's supersedes names it, or every item made from it is closed", ar: "تسميه فكرة أحدث كمستبدل، أو كل عنصر نشأ منه مغلق" },
  ofIdeas: { en: "of idea(s)", ar: "من الأفكار" },
  showOnlyIdeas: { en: "show only ideas (click again to clear)", ar: "أظهر الأفكار فقط (انقر ثانية للمسح)" },
  shareItems: { en: "share of items", ar: "حصة العناصر" },
  protocolCalls: { en: "protocol calls", ar: "نداءات البروتوكول" },
  medClaimAccept: { en: "med claim→accept", ar: "متوسط مطالبة←قبول" },
  tokInOut: { en: "tok in/out", ar: "رمز داخل/خارج" },
  usd: { en: "usd", ar: "دولار" },
  perToolCounts: { en: "the per-tool counts of this item", ar: "عدادات هذا العنصر لكل أداة" },
  callsCharsTokens: { en: "calls · chars · ~ tokens ·", ar: "نداءات · أحرف · ~ رموز ·" },
  itemsBehindNumber: { en: "the items behind this number", ar: "العناصر خلف هذا الرقم" },
  bouncePct: { en: "bounce%", ar: "إرجاع%" },
  sessionNamesFold: { en: "the session names inside this kind — click to fold", ar: "أسماء الجلسات داخل هذا النوع — انقر للطي" },
  itemsDoneSuffix: { en: "— item(s), done", ar: "— عنصر(عناصر)، منجز" },
  tokensApprox: { en: "~tokens", ar: "~رموز" },
  topTools: { en: "top tools", ar: "أهم الأدوات" },
  scorecardAgent: { en: "scorecard — per agent", ar: "بطاقة نقاط — لكل وكيل" },
  scorecardTier: { en: "scorecard — per tier", ar: "بطاقة نقاط — لكل مستوى" },
  scorecardModel: { en: "scorecard — per model", ar: "بطاقة نقاط — لكل نموذج" },
  reviewersModel: { en: "reviewers — per model", ar: "المراجعون — لكل نموذج" },
  protocolRole: { en: "protocol — per role", ar: "البروتوكول — لكل دور" },
  protocolAgentKind: { en: "protocol — per agent kind", ar: "البروتوكول — لكل نوع وكيل" },
  okVerdictsRejected: { en: "ok verdicts the human later rejected", ar: "أحكام حسنًا رفضها الإنسان لاحقًا" },
  ofArchived: { en: "of archived", ar: "من المؤرشف" },
  domain: { en: "domain", ar: "المجال" },
  archivedPlus: { en: "+ archived", ar: "+ مؤرشف" },
  lessonsForDomain: { en: "lessons for #", ar: "دروس لـ #" },
  sharedByAgents: { en: "— shared by agents; brief shows the newest 10", ar: "— شاركها الوكلاء؛ يعرض الموجز أحدث 10" },
  keywordSuggestions: { en: "item(s) — from the keywords above; only adds, never removes", ar: "عنصر(عناصر) — من الكلمات المفتاحية أعلاه؛ يضيف فقط ولا يزيل" },
  overviewDrag: { en: "overview — click or drag to move the view", ar: "نظرة عامة — انقر أو اسحب لتحريك العرض" },
  clickNodeOpen: { en: "click a node to open it — Ctrl+click or middle-click focuses the graph around it", ar: "انقر عقدة لفتحها — Ctrl+click أو الزر الأوسط يركز الرسم حولها" },
  mostNodesGraph: { en: "most nodes the graph draws — the rest fold into a '+N more' node; full draws all nodes and can be slow", ar: "أكثر عدد من العقد يرسمه الرسم — تطوى البقية في عقدة '+N أخرى'؛ يرسم الخيار كامل كل العقد وقد يكون بطيئًا" },
  graphRenderer: { en: "choose how the graph is drawn — the choice overrides the automatic large-graph canvas in this tab", ar: "اختر طريقة رسم الرسم — هذا الاختيار يسبق الكانفس التلقائي للرسوم الكبيرة في هذا التبويب" },
  graphRendererMermaid: { en: "Mermaid", ar: "Mermaid" },
  graphRendererCanvas: { en: "canvas", ar: "كانفس" },
  graphCanvas: { en: "dependency graph canvas", ar: "لوحة رسم التبعيات" },
  graphCanvasLoading: { en: "loading the canvas renderer…", ar: "تحميل عارض الكانفس…" },
  graphNoMatches: { en: "no matches", ar: "لا نتائج" },
  graphHiddenMore: { en: "+{count} more — narrow the search or raise the node limit", ar: "+{count} أخرى — ضيق البحث أو ارفع عدد العقد" },
  nodes80: { en: "80 nodes", ar: "80 عقدة" },
  nodes200: { en: "200 nodes", ar: "200 عقدة" },
  nodes350: { en: "350 nodes", ar: "350 عقدة" },
  nodes500: { en: "500 nodes", ar: "500 عقدة" },
  graphTooLarge: { en: "the graph is not drawn — its source has {characters} characters, over the safe limit of {limit}; narrow the search or lower the node limit", ar: "لم يُرسم الرسم — يحتوي مصدره على {characters} حرفًا، فوق الحد الآمن {limit}؛ ضيق البحث أو قلل عدد العقد" },
  graphRenderFailed: { en: "the graph could not be drawn — narrow the search or lower the node limit", ar: "تعذر رسم الرسم — ضيق البحث أو قلل عدد العقد" },
  linkedStep: { en: "also show tasks one step away: dependencies, dependents, parent and children", ar: "أظهر أيضًا المهام على بعد خطوة: التبعيات والمعتمدين والأب والأبناء" },
  graphScopedPlan: { en: "graph scoped to this plan and its parts", ar: "الرسم محدد بهذه الخطة وأجزائها" },
  plan: { en: "plan", ar: "خطة" },
  backFullGraph: { en: "back to the full graph", ar: "ارجع إلى الرسم الكامل" },
  graphScopedNeighbourhood: { en: "graph scoped to the neighbourhood around this item — hops step over dependencies both ways and parent/child links", ar: "الرسم محدد بجوار هذا العنصر — تقفز الخطوات عبر التبعيات في الاتجاهين وروابط الأب/الابن" },
  around: { en: "around", ar: "حول" },
  backToThe: { en: "back to the", ar: "ارجع إلى" },
  narrowHop: { en: "narrow — one hop fewer", ar: "ضيق — قفزة أقل" },
  hop: { en: "hop", ar: "قفزة" },
  widenHop: { en: "widen — one hop deeper into dependencies", ar: "وسع — قفزة أعمق في التبعيات" },
  keyTaskDependentsAcceptance: { en: "key task — dependents wait for its acceptance", ar: "مهمة أساسية — تنتظر التوابع قبولها" },
  satisfiedReviewUnblocks: { en: "satisfied only by review_unblocks — it may still be rejected", ar: "تشبع فقط بـ review_unblocks — قد ترفض لاحقًا" },
  noLessonsBound: { en: "no lessons bound to — an agent binds one with lesson {domain, text, : [\"\"]}", ar: "لا دروس مرتبطة بـ — يربط الوكيل واحدًا بـ lesson {domain, text, : [\"\"]}" },
  plusDomain: { en: "+ domain", ar: "+ مجال" },
  prev: { en: "← prev", ar: "← السابق" },
  next: { en: "next →", ar: "التالي →" },
  whenDependentsStart: { en: "when dependents may start", ar: "متى يمكن للتوابع أن تبدأ" },
  waitsOn: { en: "waits on", ar: "ينتظر" },
  unblocksArrow: { en: "unblocks →", ar: "يفك الحجب ←" },
  partsDone: { en: "/ parts done", ar: "/ أجزاء منجزة" },
  headlineFeature: { en: "headline — the feature's quality in one line", ar: "العنوان — جودة الميزة في سطر واحد" },
  completionFeature: { en: "completion — how far the feature's parts got (unplanned, planned, incomplete, complete)", ar: "الاكتمال — مدى تقدم أجزاء الميزة (غير مخطط، مخطط، غير كامل، كامل)" },
  correctnessFeature: { en: "correctness — an open problem item makes the feature buggy", ar: "الصحة — عنصر مشكلة مفتوح يجعل الميزة معيبة" },
  activityFeature: { en: "activity — whether a part can move right now (idle, active, blocked)", ar: "النشاط — هل يمكن لجزء أن يتحرك الآن (خامل، نشط، محجوب)" },
  noPlanFeature: { en: "no plan names this feature yet — set", ar: "لا خطة تسمي هذه الميزة بعد — اضبط" },
  featureColon: { en: "feature:", ar: "الميزة:" },
  onEpic: { en: "on an epic", ar: "في ملحمة" },
  whyPartNotDone: { en: "why this part is not done", ar: "لماذا هذا الجزء غير منجز" },
  fromIdeas: { en: "from ideas:", ar: "من الأفكار:" },
  editDependencies: { en: "edit dependencies — comma-separated ids; empty clears", ar: "حرر التبعيات — معرّفات مفصولة بفواصل؛ الفراغ يمسح" },
  policyDetails: { en: "policy lives in details", ar: "السياسة في التفاصيل" },
  whenColon: { en: "when:", ar: "متى:" },
  doneSatisfiesDependents: { en: "done satisfies dependents under every setting — this is stored policy for a rerun", ar: "الإنجاز يشبع التوابع في كل إعداد — هذه سياسة مخزنة لإعادة التشغيل" },
  appliesReopened: { en: "applies if reopened", ar: "يطبق إذا أعيد فتحه" },
  featurePlanDelivers: { en: "the feature this plan delivers", ar: "الميزة التي تسلمها هذه الخطة" },
  featurePlanDeliversId: { en: "the feature this plan delivers — a feature item id; empty clears", ar: "الميزة التي تسلمها هذه الخطة — معرّف عنصر ميزة؛ الفراغ يمسح" },
  foundBy: { en: "Found by", ar: "وجد بواسطة" },
  problemsFoundTitle: { en: "Problems found", ar: "مشكلات موجودة" },
  editRelates: { en: "edit relates — comma-separated ids this item references (ideas, other sources); empty clears", ar: "حرر الارتباطات — معرّفات مفصولة بفواصل يشير إليها هذا العنصر (أفكار، مصادر أخرى)؛ الفراغ يمسح" },
  ofDone: { en: "of done", ar: "من المنجز" },
  releaseButtonAbove: { en: "· ago — release via the button above", ar: "· منذ — حرر بالزر أعلاه" },
  developedBy: { en: "· developed by", ar: "· طوره" },
  peerReviewedBy: { en: "— peer-reviewed by", ar: "— راجعه الزملاء" },
  reviewerJudgement: { en: "the reviewer leans but wants your judgement — never auto-accepted", ar: "المراجع يميل لكنه يريد حكمك — لا يقبل تلقائيًا أبدًا" },
  autoAcceptLabel: { en: "⏱ auto-accept", ar: "⏱ قبول تلقائي" },
  exitBy: { en: "exit @ · by", ar: "خروج @ · بواسطة" },
  resultOlderCheck: { en: "the result is older than the check's max_age, or the repo moved past the recorded commit", ar: "النتيجة أقدم من max_age للفحص، أو تحرك المستودع بعد الالتزام المسجل" },
  boundAppLessons: { en: "bound to this app — brief of work that touches it shows them first", ar: "مرتبطة بهذا التطبيق — يعرضها موجز العمل الذي يلمسه أولًا" },
  tellAgentHelp: { en: "— a message for the item's holder; the agent reads it with GET /agent/mail and answers with ack. 'stop', 'pause' or 'halt' sends urgent.", ar: "— رسالة لحامل العنصر؛ يقرأها الوكيل بـ GET /agent/mail ويجيب بإقرار. 'stop' أو 'pause' أو 'halt' يرسل عاجلًا." },
  pushedBackspace: { en: "pushed ⌫", ar: "مدفوع ⌫" },
  isColon: { en: "is:", ar: "هو:" },
  featSlash: { en: "feat /", ar: "ميزة /" },
  itemPercent: { en: ": item (%)", ar: ": عنصر (%)" },
  targetArrow: { en: "target →", ar: "هدف ←" },
  filterMachineAction: { en: "filter machine / agent / item / action", ar: "رشح جهازًا / وكيلًا / عنصرًا / إجراءً" },
  remoteLastKnown: { en: "remote not reachable — counts are last-known", ar: "البعيد غير متاح — الأعداد آخر معلومة" },
  lastKnown: { en: "— last known", ar: "— آخر معلومة" },
  noThere: { en: "no there", ar: "لا يوجد هناك" },
  ideaItemsDone: { en: "idea — of items that name it are done", ar: "فكرة — من العناصر التي تسميها منجزة" },
  planPartsFinishedGraph: { en: "plan — parts finished — open the dependency graph", ar: "خطة — أجزاء منجزة — افتح رسم التبعيات" },
  writeGuidelineEntity: { en: "write guidelines/<slug>.guideline.md in state proposed — you activate it as usual", ar: "اكتب guidelines/<slug>.guideline.md في حالة مقترح — فعله كالمعتاد" },
  notAnsweredYet: { en: "not answered yet", ar: "لم يُجب بعد" },
  markdownGlyph: { en: "⟨/⟩ markdown", ar: "⟨/⟩ ماركداون" },
  noSimpleVersion: { en: "(no simple version — ask an agent: simple <id> {text})", ar: "(لا نسخة مبسطة — اطلب من وكيل: simple <id> {text})" },
  taskFileEmpty: { en: "(the task file is empty)", ar: "(ملف المهمة فارغ)" },
  noWalkthrough: { en: "(none — this submission predates required walkthroughs)", ar: "(لا شيء — هذا التسليم يسبق إلزام الشرح)" },
  notPushed: { en: "not pushed", ar: "غير مدفوع" },
  sendBackWhatFix: { en: "send back — what must the coder fix?", ar: "إرجاع — ما الذي يجب أن يصلحه المبرمج؟" },
  holdReason: { en: "hold reason", ar: "سبب الإيقاف" },
  waits: { en: "waits", ar: "ينتظر" },
  waitVerb: { en: "wait", ar: "ينتظر" },
  opt: { en: "opt", ar: "خيار" },
  saving: { en: "saving…", ar: "جارٍ الحفظ…" },
  adding: { en: "adding…", ar: "جارٍ الإضافة…" },
  technical: { en: "technical", ar: "تقني" },
  walkthrough: { en: "walkthrough", ar: "الشرح" },
  evidence: { en: "evidence", ar: "الدليل" },
  full: { en: "full", ar: "كامل" },
  created: { en: "created", ar: "الإنشاء" },
  adviceGroup: { en: "advice group", ar: "مجموعة نصيحة" },
  filterRows: { en: "filter rows…", ar: "رشّح الصفوف…" },
  viewEmpty: { en: "the view is empty", ar: "العرض فارغ" },
  noRowsMatch: { en: "no row matches", ar: "لا صف يطابق" },
  viewNotRendered: { en: "this view kind has no screen yet", ar: "لا توجد شاشة لهذا النوع من العروض بعد" },
  expand: { en: "expand", ar: "وسّع" },
  collapse: { en: "collapse", ar: "اطوِ" },
  viewProgress: { en: "{done} of {total} leaves done", ar: "{done} من {total} الأوراق منجزة" },
  // TE-0641 — the gantt screen and the shared gantt control
  ganttDay: { en: "day", ar: "يوم" },
  ganttWeek: { en: "week", ar: "أسبوع" },
  ganttMonth: { en: "month", ar: "شهر" },
  ganttToday: { en: "today", ar: "اليوم" },
  ganttZoom: { en: "axis zoom", ar: "تكبير المحور" },
  ganttMilestone: { en: "milestone", ar: "مَعْلَم" },
  ganttFlags: { en: "flags", ar: "أعلام" },
  ganttUnscheduled: { en: "unscheduled", ar: "غير مجدولة" },
  // TE-0630 — the focus screen
  focus: { en: "focus", ar: "تركيز" },
  focusCapture: { en: "capture — one line, Enter", ar: "التقاط — سطر واحد ثم Enter" },
  focusMinutes: { en: "minutes", ar: "دقائق" },
  focusLowEnergy: { en: "low energy", ar: "طاقة منخفضة" },
  focusLowEnergyHint: { en: "prefer items that fit a short burst", ar: "فضّل العناصر التي تناسب دفعة قصيرة" },
  focusNow: { en: "Now?", ar: "الآن؟" },
  focusNothingNow: { en: "Nothing to do now.", ar: "لا يوجد ما يُنجز الآن." },
  focusStart: { en: "Start", ar: "ابدأ" },
  focusPark: { en: "park", ar: "أوقف مؤقتًا" },
  focusWaiting: { en: "waiting on…", ar: "بانتظار…" },
  focusWaitingPrompt: { en: "what are you waiting on?", ar: "على ماذا تنتظر؟" },
  focusWaitingLabel: { en: "person", ar: "الشخص" },
  focusWaitingPlaceholder: { en: "a name", ar: "اسم" },
  focusNoBody: { en: "(no notes yet)", ar: "(لا ملاحظات بعد)" },
  // TE-0631 — the close-time remember prompt
  focusRemember: { en: "Anything to remember?", ar: "هل من شيء تتذكره؟" },
  focusRememberPlaceholder: { en: "a note for later — optional", ar: "ملاحظة لاحقًا — اختياري" },
  focusRememberSkip: { en: "Skip", ar: "تخطَّ" },
  // TE-0648 — the capture form's optional fields and the pick's field chips
  focusDetails: { en: "details", ar: "تفاصيل" },
  focusPriority: { en: "priority", ar: "الأولوية" },
  focusPriorityNow: { en: "now", ar: "الآن" },
  focusPrioritySoon: { en: "soon", ar: "قريبًا" },
  focusPriorityLater: { en: "later", ar: "لاحقًا" },
  focusStartOn: { en: "start", ar: "البداية" },
  focusDue: { en: "due", ar: "الاستحقاق" },
  focusRepeat: { en: "repeat", ar: "التكرار" },
  focusRepeatHint: { en: "a cadence — 1d, 2w, 1m, 1y", ar: "وتيرة — 1d, 2w, 1m, 1y" },
  focusContext: { en: "context", ar: "السياق" },
  // TE-0636 — the your-desk mandate controls
  actAsMe: { en: "act as me", ar: "تصرف نيابة عني" },
  actAsMeHint: { en: "a mandate — an agent may do these human-seat actions inside the scope", ar: "توكيل — يجوز لوكيل أن يقوم بهذه إجراءات المقعد البشري داخل النطاق" },
  mandateRequest: { en: "request", ar: "الطلب" },
  mandateRequestPlaceholder: { en: "what may the agent do for you?", ar: "ماذا يجوز للوكيل أن يفعل لك؟" },
  mandateScope: { en: "scope", ar: "النطاق" },
  mandatePowers: { en: "powers", ar: "الصلاحيات" },
  mandateMaxRuns: { en: "max runs", ar: "أقصى عدد تشغيلات" },
  mandateProposeConfirm: { en: "propose + confirm", ar: "اقترح وأكّد" },
  mandateNeedsFields: { en: "a mandate needs a request, a scope and at least one power", ar: "يحتاج التوكيل إلى طلب ونطاق وصلاحية واحدة على الأقل" },
  mandateLive: { en: "live", ar: "نشط" },
  mandateRuns: { en: "runs", ar: "تشغيلات" },
  // TE-0638 — the steward gate, the scope editor and the full mandate fields
  mandateNoSteward: { en: "no steward — set run.steward in ~/.teamengage/machine.yaml", ar: "لا وكيل قرارات — عيّن run.steward في ~/.teamengage/machine.yaml" },
  mandateNoStewardIdle: { en: "no steward — idle", ar: "لا وكيل — خامل" },
  mandateCopyExample: { en: "click to copy", ar: "انقر للنسخ" },
  mandateCopied: { en: "copied", ar: "نُسخ" },
  mandateCopyFailed: { en: "copy failed — select the line by hand", ar: "فشل النسخ — حدّد السطر يدويًا" },
  mandateEscalate: { en: "escalate — always ask you first", ar: "صعّد — اسألني دائمًا أولًا" },
  mandateMaxHours: { en: "max hours", ar: "أقصى ساعات" },
  mandateNoProgress: { en: "stop after this many no-progress returns", ar: "أوقف بعد هذا العدد من مرات غياب التقدم" },
  mandateHoursLeft: { en: "left", ar: "متبقٍ" },
  // TE-0691 — the steward card's run status line, the no-decisions warning
  // and the 'run again' lever that clears the mandate's seat memory
  stewardRunRunning: { en: "running since {age} ago", ar: "يعمل منذ {age}" },
  stewardRunDone: { en: "last run {age} ago — {n} decision(s)", ar: "آخر تشغيل قبل {age} — {n} قرار" },
  stewardRunLog: { en: "log", ar: "السجل" },
  stewardRunNoDecisions: { en: "last run made no decisions — read the log", ar: "آخر تشغيل لم يتخذ قرارات — اقرأ السجل" },
  stewardRunAgain: { en: "run again", ar: "أعد التشغيل" },
  stewardRunAgainDone: { en: "seat memory cleared — a new run starts on the next tick", ar: "مُسحت ذاكرة المقعد — يبدأ تشغيل جديد في الدورة التالية" },
  // TEO-0001 — the one-click act-as-me path
  mandateCustom: { en: "custom", ar: "تخصيص" },
  mandateCustomHint: { en: "open the form to set the scope, powers and limits yourself", ar: "افتح النموذج لتعيين النطاق والصلاحيات والحدود بنفسك" },
  mandateQuickRequest: {
    en: "finish all ready and in-review tasks — approve plannable drafts, answer open questions, accept submissions in dependency order; decide flagged questions yourself and list each decision in the report",
    ar: "أنهِ كل الجاهز وما ينتظر المراجعة — اعتمد المسودات القابلة للتخطيط، أجب عن الأسئلة المفتوحة، اقبل الأعمال المرسلة بترتيب التبعيات؛ قرّر بنفسك الأسئلة المعلّمة واذكر كل قرار في التقرير",
  },
  actAsMeQuickNote: { en: "it can then do those human-seat actions anywhere in this workspace until you end it — accept merges submissions itself", ar: "يمكنه بعدها القيام بهذه إجراءات المقعد البشري في أي مكان في مساحة العمل حتى تُنهيه — القبول يدمج الأعمال المرسلة بنفسه" },
  // TE-0681 — the mandate confirm preview's dispatch-filter fix
  mandateSetDispatchFilter: { en: "set the dispatch filter to this scope", ar: "عيّن مرشح الإرسال على هذا النطاق" },
  mandateFilterSet: { en: "dispatch filter set", ar: "عُيّن مرشح الإرسال" },
  // TE-0690 / TEO-0024 — the team page's Floor / Stewards / My desk tabs
  teamTabFloor: { en: "floor", ar: "الطابق" },
  teamTabStewards: { en: "stewards", ar: "الوكلاء" },
  teamTabMyDesk: { en: "my desk", ar: "مكتبي" },
  teamStewardActive: { en: "steward {id} active", ar: "الوكيل {id} نشط" },
  deskRoomTitle: { en: "my desk · waits on you", ar: "مكتبي · بانتظارك" },
  deskStewardRoom: { en: "steward", ar: "الوكيل" },
  deskDelegateRoom: { en: "delegate", ar: "تفويض" },
  deskNoMandates: { en: "no legacy mandate", ar: "لا توكيلًا قديمًا" },
  deskWaitOnYou: { en: "{n} wait on you", ar: "{n} بانتظارك" },
  deskItemsWaitOnYou: { en: "{n} items wait on you", ar: "{n} عناصر بانتظارك" },
  deskAllClear: { en: "all clear — nothing waits on you", ar: "كل شيء واضح — لا شيء ينتظرك" },
  deskOldest: { en: "oldest {age}", ar: "الأقدم {age}" },
  deskBlocksAgent: { en: "{id} blocks {agent}", ar: "{id} يحجب {agent}" },
  deskBlocks: { en: "blocks {agent}", ar: "يحجب {agent}" },
  deskWaitsOn: { en: "waits on {ids}", ar: "ينتظر {ids}" },
  deskOpen: { en: "open my desk ›", ar: "افتح مكتبي ›" },
  deskSortImpact: { en: "by impact", ar: "حسب الأثر" },
  deskSortOldest: { en: "oldest", ar: "الأقدم" },
  deskOpenInbox: { en: "open inbox ({n}) ›", ar: "افتح الوارد ({n}) ›" },
  deskKindQuestion: { en: "question", ar: "سؤال" },
  deskKindReviewOk: { en: "review ok", ar: "المراجعة سليمة" },
  deskKindReviewIssues: { en: "review issues", ar: "ملاحظات المراجعة" },
  deskAdvice: { en: "advice", ar: "نصيحة" },
  deskUseAdvice: { en: "use advice", ar: "استخدم النصيحة" },
  deskAnswer: { en: "answer…", ar: "أجب…" },
  deskDiff: { en: "diff", ar: "الفرق" },
  deskBounce: { en: "bounce", ar: "أرجِع" },
  deskMore: { en: "more actions", ar: "إجراءات أخرى" },
  deskCoveredTip: { en: "a live mandate covers this item", ar: "توكيل نشط يغطي هذا العنصر" },
  deskAcceptOk: { en: "accept {n} with review ok", ar: "اقبل {n} بمراجعة سليمة" },
  deskAcceptOkHint: { en: "one confirm lists all — each accept merges its claim's worktree", ar: "تأكيد واحد يسرد الكل — كل قبول يدمج شجرة عمل مطالبته" },
  deskCoversWarn: { en: "covers {x} of your {n} items", ar: "يغطي {x} من عناصرك الـ{n}" },
  deskCoversMissing: { en: "{ids} are outside its scope", ar: "{ids} خارج نطاقه" },
  deskCoverAdd: { en: "add the {n} items", ar: "أضف العناصر الـ{n}" },
  stewardsTitle: { en: "stewards", ar: "الوكلاء" },
  stewardsCount: { en: "{n} active · 3 at desk", ar: "{n} نشط · 3 في المكاتب" },
  stewardSlotLight: { en: "light", ar: "خفيف" },
  stewardSlotFull: { en: "full", ar: "كامل" },
  stewardSlotCustom: { en: "custom", ar: "مخصص" },
  stewardCurrent: { en: "current", ar: "الحالي" },
  stewardWorking: { en: "working", ar: "يعمل" },
  stewardReviewing: { en: "reviewing", ar: "يراجع" },
  stewardPaused: { en: "paused", ar: "متوقف مؤقتًا" },
  stewardStandby: { en: "standby", ar: "استعداد" },
  stewardOff: { en: "off", ar: "مطفأ" },
  stewardOffShort: { en: "off", ar: "مطفأ" },
  stewardNoItem: { en: "no item", ar: "لا عنصر" },
  stewardNoScope: { en: "no scope", ar: "لا نطاق" },
  stewardFilter: { en: "steward filter", ar: "مرشح الوكيل" },
  stewardFilterPlaceholder: { en: "filter…", ar: "مرشح…" },
  stewardApplying: { en: "applying…", ar: "يُطبق…" },
  stewardApplyDone: { en: "filter applied", ar: "طُبق المرشح" },
  stewardApplyPowers: { en: "apply powers", ar: "طبق الصلاحيات" },
  stewardPowersApplyDone: { en: "powers applied", ar: "طُبقت الصلاحيات" },
  stewardMatching: { en: "matching…", ar: "يُطابق…" },
  stewardMatchCount: { en: "{n} match(es)", ar: "{n} مطابقة" },
  stewardMatchUnknown: { en: "count unavailable", ar: "العدد غير متاح" },
  stewardTrustLight: { en: "light — answer and approve", ar: "خفيف — يجيب ويعتمد" },
  stewardTrustFull: { en: "full — also accept ok reviews", ar: "كامل — ويقبل المراجعات السليمة أيضًا" },
  stewardTrustCustom: { en: "custom — you edit the powers", ar: "مخصص — تعدّل الصلاحيات" },
  stewardPowerLocked: { en: "fixed by the {slot} trust level", ar: "يثبته مستوى الثقة {slot}" },
  stewardPowerEditable: { en: "select the custom powers", ar: "اختر صلاحيات المخصص" },
  stewardRecentActions: { en: "recent actions", ar: "الإجراءات الأخيرة" },
  stewardNoActions: { en: "no actions yet", ar: "لا إجراءات بعد" },
  stewardRunHistory: { en: "run history", ar: "سجل التشغيل" },
  stewardRunLiveShort: { en: "live · started {age} ago", ar: "يعمل · بدأ قبل {age}" },
  stewardRunExitShort: { en: "ended {age} ago · {n} decision(s)", ar: "انتهى قبل {age} · {n} قرار" },
  stewardStripOpen: { en: "open the stewards tab", ar: "افتح تبويب الوكلاء" },
  stewardCoveredBy: { en: "{item} is covered by {steward}", ar: "{item} يغطيه {steward}" },
  stewardRefusalCount: { en: "{n} item(s) stay outside the filter", ar: "{n} عناصر تبقى خارج المرشح" },
  stewardCoveredCount: { en: "{n} covered by {steward}", ar: "{n} يغطيها {steward}" },
  stewardMoreItems: { en: "+{n} more", ar: "+{n} أخرى" },
  stewardPileCount: { en: "{n} items", ar: "{n} عناصر" },
  stewardNoLog: { en: "no run log yet", ar: "لا سجل تشغيل بعد" },
  stewardSummaryWorkOne: { en: "works on one item", ar: "يعمل على عنصر واحد" },
  stewardSummaryWorkMany: { en: "works on {n} items", ar: "يعمل على {n} عناصر" },
  stewardSummaryReviewOne: { en: "reviews one item", ar: "يراجع عنصرًا واحدًا" },
  stewardSummaryReviewMany: { en: "reviews {n} items", ar: "يراجع {n} عناصر" },
  legacyMandateName: { en: "legacy mandate", ar: "توكيل قديم" },
  legacyMandates: { en: "legacy mandates", ar: "توكيلات قديمة" },
  stewardName: { en: "steward", ar: "الوكيل" },
  stewardMay: { en: "may", ar: "يستطيع" },
  stewardAsks: { en: "asks you", ar: "يسألك" },
  stewardAll: { en: "all {n} ›", ar: "الكل {n} ›" },
  delegateTitle: { en: "delegate to the steward", ar: "فوّض إلى الوكيل" },
  delegateWhat: { en: "what", ar: "ماذا" },
  delegateWhatMine: { en: "my {n} waiting items", ar: "عناصري الـ{n} المنتظرة" },
  delegateWhatFilter: { en: "the current dispatch filter", ar: "مرشح الإرسال الحالي" },
  delegateWhatPick: { en: "pick scope…", ar: "اختر النطاق…" },
  delegateTrust: { en: "trust level", ar: "مستوى الثقة" },
  delegateTrustLight: { en: "light — answer and approve", ar: "خفيفة — يجيب ويعتمد" },
  delegateTrustFull: { en: "full — also accept ok reviews", ar: "كاملة — ويقبل المراجعات السليمة أيضًا" },
  delegateTrustCustom: { en: "custom powers…", ar: "صلاحيات مخصصة…" },
  delegateStopLine: { en: "stops after {n} runs with no progress", ar: "يتوقف بعد {n} تشغيلات بلا تقدم" },
  delegateStart: { en: "start steward", ar: "ابدأ الوكيل" },
  delegateRequestMine: { en: "handle my desk — {n} items wait on the human", ar: "عالج مكتبي — {n} عناصر تنتظر الإنسان" },
  delegateRequestScope: { en: "handle this scope: {scope}", ar: "عالج هذا النطاق: {scope}" },
  delegateCoverRequest: { en: "also cover the rest of my desk items", ar: "غطِّ أيضًا بقية عناصر مكتبي" },
};

const hasBrowser = typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";
const uiPort = hasBrowser ? location.port || (location.protocol === "https:" ? "443" : "80") : "80";
const langStoreKey = `te.lang.${uiPort}`;

const hashParams = () => {
  if (!hasBrowser) return new URLSearchParams();
  const raw = location.hash.replace(/^#\/?/, "");
  const at = raw.indexOf("?");
  return new URLSearchParams(at < 0 ? "" : raw.slice(at + 1));
};
const searchParams = () => new URLSearchParams(hasBrowser ? location.search : "");
// case is input noise, never a refusal — AR and ar mean the same language
const normalLang = (value) => (String(value ?? "").toLowerCase() === "ar" ? "ar" : "en");
const storedLang = () => {
  if (!hasBrowser) return "";
  try {
    return localStorage.getItem(langStoreKey) ?? "";
  } catch {
    return "";
  }
};

let activeLang = normalLang(searchParams().get("lang") ?? hashParams().get("lang") ?? storedLang() ?? "en");
const listeners = new Set();

const applyDocumentLang = () => {
  if (!hasBrowser) return;
  document.documentElement.lang = activeLang;
  document.documentElement.dir = activeLang === "ar" ? "rtl" : "ltr";
};

const installRtlShim = () => {
  if (!hasBrowser || document.getElementById("te-rtl-shim")) return;
  const rules = [];
  const space = ["0", "1", "2", "3", "4", "5"];
  const lengths = { 0: "0", 1: ".25rem", 2: ".5rem", 3: "1rem", 4: "1.5rem", 5: "3rem" };
  for (const n of space) {
    rules.push(`[dir="rtl"] .ms-${n}{margin-left:0!important;margin-right:${lengths[n]}!important}`);
    rules.push(`[dir="rtl"] .me-${n}{margin-right:0!important;margin-left:${lengths[n]}!important}`);
    rules.push(`[dir="rtl"] .ps-${n}{padding-left:0!important;padding-right:${lengths[n]}!important}`);
    rules.push(`[dir="rtl"] .pe-${n}{padding-right:0!important;padding-left:${lengths[n]}!important}`);
  }
  rules.push('[dir="rtl"] .ms-auto{margin-left:0!important;margin-right:auto!important}');
  rules.push('[dir="rtl"] .me-auto{margin-right:0!important;margin-left:auto!important}');
  rules.push('[dir="rtl"] .text-start{text-align:right!important}');
  rules.push('[dir="rtl"] .text-end{text-align:left!important}');
  rules.push('[dir="rtl"] .end-0{right:auto!important;left:0!important}');
  rules.push('[dir="rtl"] .start-0{left:auto!important;right:0!important}');
  rules.push('[dir="rtl"] .form-check{padding-left:0;padding-right:1.5em}');
  rules.push('[dir="rtl"] .form-check-input{float:right;margin-left:0;margin-right:-1.5em}');
  rules.push('[dir="rtl"] .dropdown-menu-end{right:auto!important;left:0!important}');
  const style = document.createElement("style");
  style.id = "te-rtl-shim";
  style.textContent = rules.join("\n");
  document.head.appendChild(style);
};

const writeLangUrl = () => {
  if (!hasBrowser) return;
  const params = searchParams();
  params.set("lang", activeLang);
  let hash = location.hash;
  const raw = hash.replace(/^#\/?/, "");
  const at = raw.indexOf("?");
  if (at >= 0) {
    const hp = new URLSearchParams(raw.slice(at + 1));
    if (hp.has("lang")) {
      hp.delete("lang");
      const rest = hp.toString();
      hash = "#/" + raw.slice(0, at) + (rest ? `?${rest}` : "");
    }
  }
  const q = params.toString();
  history.replaceState(null, "", location.pathname + (q ? `?${q}` : "") + hash);
};

export const lang = () => activeLang;
export const isRtl = () => activeLang === "ar";
export const onLang = (f) => {
  listeners.add(f);
  return () => listeners.delete(f);
};

const persistLang = () => {
  if (!hasBrowser) return;
  try {
    localStorage.setItem(langStoreKey, activeLang);
  } catch {
    /* storage blocked — the URL still carries the choice */
  }
};

export const setLang = (next) => {
  const lang = normalLang(next);
  const changed = lang !== activeLang;
  activeLang = lang;
  persistLang();
  writeLangUrl();
  applyDocumentLang();
  if (changed) for (const f of listeners) f(activeLang);
};

/** Pick one string out of a plain-or-localized pack display value. */
export const pickLang = (value, lang = activeLang) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const localized = value;
    return localized[normalLang(lang)] ?? localized.en ?? localized.ar ?? "";
  }
  return String(value);
};

const textKey = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const englishText = new Map();
for (const row of Object.values(UI_STRINGS)) {
  const key = textKey(row.en);
  if (key && !englishText.has(key)) englishText.set(key, row.ar);
}
const phraseKeys = [...englishText.keys()].filter((key) => key.includes(" ")).sort((a, b) => b.length - a.length);
const phraseKeysByFirst = new Map();
for (const key of phraseKeys) {
  const first = key[0] ?? "";
  if (!phraseKeysByFirst.has(first)) phraseKeysByFirst.set(first, []);
  phraseKeysByFirst.get(first).push(key);
}
const wordChar = (c) => c !== undefined && /[a-z0-9]/i.test(c);
const phraseAt = (lower, key, at) => {
  if (!lower.startsWith(key, at)) return false;
  const before = lower[at - 1];
  const after = lower[at + key.length];
  return (!wordChar(before) || !/[a-z0-9]/i.test(key[0] ?? "")) && (!wordChar(after) || !/[a-z0-9]/i.test(key[key.length - 1] ?? ""));
};
const translatePhrase = (text) => {
  const lower = text.toLowerCase();
  let out = "";
  let at = 0;
  while (at < text.length) {
    const key = (phraseKeysByFirst.get(lower[at]) ?? []).find((k) => phraseAt(lower, k, at));
    if (key) {
      out += englishText.get(key);
      at += key.length;
    } else {
      out += text[at];
      at += 1;
    }
  }
  return out;
};
const translateInline = (input) => {
  if (activeLang !== "ar" || !/[A-Za-z]/.test(input)) return input;
  const core = input.replace(/\s+/g, " ").trim();
  if (!core) return input;
  const exact = englishText.get(textKey(core));
  const translated = exact ?? translatePhrase(core);
  if (translated === core) return input;
  return `${/^\s/.test(input) ? " " : ""}${translated}${/\s$/.test(input) ? " " : ""}`;
};
const expressionMark = (i) => `\uE000${i}\uE001`;
const expressionMarkRe = /\uE000(\d+)\uE001/g;
const translateMarkedText = (value) =>
  value
    .split(expressionMarkRe)
    .map((part, i) => (i % 2 ? `\uE000${part}\uE001` : translateInline(part)))
    .join("");
const translatableAttribute = /(\s(?:title|placeholder|aria-label|alt)\s*=\s*)("([^"]*)"|'([^']*)')/gi;
const localizeAttributes = (chunk) =>
  chunk.replace(translatableAttribute, (_all, head, quoted, doubleQuoted, singleQuoted) => {
    const quote = quoted[0];
    const value = doubleQuoted ?? singleQuoted ?? "";
    return `${head}${quote}${translateMarkedText(value)}${quote}`;
  });
export const localizeMarkup = (chunk) => {
  if (activeLang !== "ar") return chunk;
  const input = localizeAttributes(chunk);
  let out = "";
  let text = "";
  let tag = "";
  let inTag = false;
  let quote = "";
  const flushText = () => {
    out += translateMarkedText(text);
    text = "";
  };
  const flushTag = () => {
    out += tag;
    tag = "";
    inTag = false;
  };
  for (const c of input) {
    if (inTag) {
      tag += c;
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") flushTag();
    } else if (c === "<") {
      flushText();
      inTag = true;
      tag = c;
    } else text += c;
  }
  if (inTag) out += tag;
  else flushText();
  return out;
};
export const localizedHtml = (base) => {
  const cache = new WeakMap();
  return (strings, ...values) => {
    if (activeLang !== "ar") return base(strings, ...values);
    const hit = cache.get(strings);
    if (hit?.lang === activeLang) return base(hit.strings, ...values);
    const joined = strings.map((part, i) => part + (i < values.length ? expressionMark(i) : "")).join("");
    const localized = localizeMarkup(joined);
    const mapped = [];
    let at = 0;
    for (const mark of localized.matchAll(expressionMarkRe)) {
      mapped.push(localized.slice(at, mark.index));
      at = mark.index + mark[0].length;
    }
    mapped.push(localized.slice(at));
    if (mapped.length !== strings.length) return base(strings, ...values);
    cache.set(strings, { lang: activeLang, strings: mapped });
    return base(mapped, ...values);
  };
};

/** One-line translation helper: t("inbox", "الوارد"), t({en, ar}), or t("inbox") through UI_STRINGS. */
export const t = (en, ar) => {
  if (typeof en === "object" && en !== null) return pickLang(en);
  if (ar !== undefined) return pickLang({ en, ar });
  if (activeLang !== "ar") return String(en ?? "");
  return englishText.get(textKey(en)) ?? String(en ?? "");
};
export const tk = (key) => pickLang(UI_STRINGS[key] ?? { en: key });
export const tt = (strings, ...values) => {
  const parts = activeLang === "ar" ? strings.map((part) => translateInline(part)) : strings;
  return parts.reduce((out, part, i) => out + part + (i < values.length ? String(values[i] ?? "") : ""), "");
};
export const tf = (en, vars = {}) => t(en).replace(/\{([a-zA-Z0-9_]+)\}/g, (all, name) => vars[name] ?? all);
/** Format a UI_STRINGS key in the active language. */
export const tfk = (key, vars = {}) => tk(key).replace(/\{([a-zA-Z0-9_]+)\}/g, (all, name) => vars[name] ?? all);

const localizeLabel = (spec, lang) =>
  spec?.label === undefined ? spec : { ...spec, label: pickLang(spec.label, lang) };
const localizeFields = (fields, lang) =>
  Object.fromEntries(
    Object.entries(fields ?? {}).map(([name, spec]) => [name, localizeLabel(spec, lang)]),
  );
const localizeTransitionUi = (ui, lang) => {
  const one = (hint) => localizeLabel(hint, lang);
  return Array.isArray(ui) ? ui.map(one) : one(ui);
};

/**
 * The pack API serves both languages; the pack store keeps the active one so
 * its existing statusLabel/typeLabel callers render localized text with no
 * pack.js change. Plain strings pass through unchanged.
 */
export const localizePackData = (data, lang = activeLang) => {
  if (!data?.packs) return data;
  const packs = Object.fromEntries(
    Object.entries(data.packs).map(([name, pack]) => [
      name,
      {
        ...pack,
        meta:
          pack.meta === undefined
            ? pack.meta
            : {
                ...pack.meta,
                title: pickLang(pack.meta.title, lang),
                tagline: pack.meta.tagline === undefined ? undefined : pickLang(pack.meta.tagline, lang),
              },
        statuses: (pack.statuses ?? []).map((s) => ({ ...s, display: localizeLabel(s.display, lang) })),
        types: (pack.types ?? []).map((type) => ({
          ...type,
          display: localizeLabel(type.display, lang),
          // TE-0817: a type's per-status label override localizes the same way
          status_display:
            type.status_display === undefined
              ? undefined
              : Object.fromEntries(
                  Object.entries(type.status_display).map(([s, spec]) => [
                    s,
                    localizeLabel(spec, lang),
                  ]),
                ),
        })),
        fields: localizeFields(pack.fields, lang),
        node_fields: pack.node_fields === undefined ? undefined : localizeFields(pack.node_fields, lang),
        transitions: (pack.transitions ?? []).map((transition) => ({
          ...transition,
          ui: transition.ui === undefined ? undefined : localizeTransitionUi(transition.ui, lang),
        })),
      },
    ]),
  );
  return { ...data, packs };
};

/** Draw the common E / ع control beside the workspace picker and theme toggle. */
export const installLanguageControl = () => {
  if (!hasBrowser) return;
  const theme = document.getElementById("theme-toggle");
  const bar = theme?.parentElement;
  if (!theme || !bar || document.getElementById("te-lang-picker")) return;
  const host = document.createElement("div");
  host.id = "te-lang-picker";
  host.className = "btn-group btn-group-sm align-self-center ms-auto";
  host.setAttribute("role", "group");
  host.setAttribute("aria-label", "language");
  for (const code of LANGS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-outline-secondary px-2";
    button.dataset.lang = code;
    button.textContent = code === "ar" ? "ع" : "E";
    button.title = code === "ar" ? "العربية" : "English";
    button.setAttribute("aria-label", button.title);
    button.onclick = () => setLang(code);
    host.appendChild(button);
  }
  const update = () => {
    for (const b of host.querySelectorAll("button")) {
      const on = b.dataset.lang === activeLang;
      b.classList.toggle("btn-secondary", on);
      b.classList.toggle("btn-outline-secondary", !on);
      b.setAttribute("aria-pressed", String(on));
    }
  };
  update();
  onLang(update);
  theme.classList.remove("ms-auto");
  bar.insertBefore(host, theme);
};

persistLang();
applyDocumentLang();
installRtlShim();
installLanguageControl();

// TE-0625: the instance tagline — the daemon embeds the served packs'
// meta.tagline once at start (window.__TE_TAGLINE__, null when absent).
// pickLang follows the UI language; no tagline means no line and the tab
// title stays plain "TeamEngage" — never a meta.title fallback.
if (hasBrowser) {
  const instanceTagline = window.__TE_TAGLINE__ ?? null;
  const renderInstanceTagline = () => {
    const text = instanceTagline === null ? "" : pickLang(instanceTagline);
    const el = document.getElementById("te-tagline");
    if (el) el.textContent = text;
    document.title = text ? `TeamEngage · ${text}` : "TeamEngage";
  };
  renderInstanceTagline();
  onLang(renderInstanceTagline);
}
