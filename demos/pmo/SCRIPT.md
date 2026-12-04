# PMO demo script — سيناريو عرض مكتب إدارة المشاريع

Use this script when you show the demo.

استخدم هذا السيناريو عندما تعرض النموذج.

## English

1. Run `te demo pmo --reset`.
2. Run the printed `demo shell` export line in the terminal used for `te` commands.
3. Open the team page link that the command prints.
4. Open the human inbox.
5. Show PRJ-0001. Point out the `due_soon` attention flag.
6. Open PRJ-0002. Explain that the project waits at the stage gate.
7. Run `te done PRJ-0002 --ws demo_pmo`. Explain that this is the human gate pass. Show that the project moves to `done`.
8. Wait for the demo daemon sweep. Show PM-0001 in the ready queue. Explain that CHK-0001 spawned exactly one checkup task.
9. Let an agent claim PM-0001. Have the agent write the portfolio report and submit it.
10. Open SITE-0001. Show the Northstar deployment context. Point out the green RAG value, KPI 91, and the KPI history 91, 87, 82.
11. Open the `portfolio`, `assets` and `projects` views in the nav — the same standard screens as the other demos.
12. Run `te validate --ws demo_pmo`. Show that there is no error.

Reset the demo with `te demo pmo --reset` before a second presentation.

## العربية

1. شغّل `te demo pmo --reset`.
2. نفّذ سطر التصدير `demo shell` المطبوع في الطرفية المستخدمة لأوامر `te`.
3. افتح رابط صفحة الفريق الذي يطبعه الأمر.
4. افتح صندوق وارد الإنسان.
5. اعرض PRJ-0001. أشر إلى علامة الانتباه `due_soon`.
6. افتح PRJ-0002. اشرح أن المشروع ينتظر عند بوابة المرحلة.
7. شغّل `te done PRJ-0002 --ws demo_pmo`. اشرح أن هذا هو اجتياز البوابة بواسطة الإنسان. اعرض انتقال المشروع إلى `done`.
8. انتظر مسح خادم النموذج. اعرض PM-0001 في قائمة الجاهز. اشرح أن CHK-0001 أنشأ مهمة فحص واحدة فقط.
9. دع وكيلاً يستلم PM-0001. اجعل الوكيل يكتب تقرير المحفظة ويسلّمه.
10. افتح SITE-0001. اعرض سياق نشر نورث ستار. أشر إلى قيمة RAG الخضراء ومؤشر الأداء 91 وسلسلة مؤشر الأداء 91، 87، 82.
11. افتح طرق العرض `portfolio` و`assets` و`projects` في شريط التنقل — الشاشات القياسية نفسها كما في العروض الأخرى.
12. شغّل `te validate --ws demo_pmo`. اعرض عدم وجود خطأ.

أعد ضبط النموذج مع `te demo pmo --reset` قبل العرض الثاني.
