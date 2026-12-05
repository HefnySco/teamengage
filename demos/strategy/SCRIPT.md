# Presenter script — strategy demo / دليل مقدم العرض — عرض الاستراتيجية

## English

Use this script after `te demo strategy --reset` prints the team page link.

### Before the demo

1. Say that Fableline Robotics is fictional.
2. Say that every person and number is fictional.
3. Open the team page link in a browser.

### Show the org layer

1. Open the `org` view — the org chart.
2. Show Fableline corporate at the root — kind company, head Lina Saeed,
   member count and supervisors on the row.
3. Show the Corporate practices department and the North and Gulf
   branches under it — each a different `unit_kind`.
4. Open the corporate unit — its Vision and Mission sections.
5. Open the `people` view.
6. Show that each person names a unit by name with the job title held
   there, a manager, direct reports and an email.

### Show the strategy tree

1. Open the `strategy` view — the tree.
2. Open `ST-0001`, the Fableline 2026 cycle.
3. Show the three weighted pillars under it.
4. Open `ST-0100`, the city-pilot pillar.
5. Show strategic goal `ST-0200` under the pillar.
6. Show goals `ST-0300` and `ST-0301` under the strategic goal.
7. Open goal `ST-0300`.
8. Open its kpi `ST-0310` — the measure: baseline, target, unit, observed value.
9. Open branch goal `ST-0305` under the North unit.
10. Show its kpi `ST-0315` and its `contributes_to` edge to `ST-0300` with its weight.
11. Open initiative `ST-0400`.
12. Show its parent chain back to the cycle.

### Show the branch view

1. Call the `strategy` view with `unit=ST-0602` (the North branch).
2. Show that the tree now holds only the North branch's part, with progress.
3. Call it again with `unit=ST-0603` for the Gulf branch.
4. Open the `initiatives` board — lanes are the accountable units.
5. Open the `scorecard` view — the kpis with value vs target.

### Live moment — the branch head approves a goal

1. Open goal `ST-0304`, the drafted Gulf city-pilots goal.
2. Say that it answers to the Gulf branch unit.
3. Approve it `as` Omar Farsi (`ST-9007`), the Gulf unit's approver.
4. Show that the goal is now active.
5. Optional counter-proof: try to approve a drafted goal `as` a person of
   another unit — the kernel refuses.

### Live moment — the agent records a check-in

1. Open check-in `ST-0500`.
2. Say that it is approved and ready.
3. Start one agent session against the demo instance. Use the printed demo port or the printed `demo shell` export.
4. Give the agent this instruction:

   > Claim ST-0500. Record 4 active city pilots in Results. Add one short
   > learning in Learnings. Submit the check-in for review.

5. Wait while the agent claims `ST-0500`.
6. Watch the card move to execution on the board.
7. Watch the card move to review when the agent submits it.
8. Open `ST-0500` as the human.
9. Read the recorded result.
10. Approve the work on the board with the accept action.
11. Show that the card is now achieved.

### Close the demo

1. Say that the human gate stayed with the human — and the branch gate
   stayed with the branch.
2. Say that the agent did the measurement work.
3. Say that the same engine carried the org layer, the tree, the owners,
   the evidence, the views and the approvals.
4. Open `README.md` if the audience asks which strategy constructs are
   still kernel gaps.

## العربية

استخدم هذا الدليل بعد أن يطبع `te demo strategy --reset` رابط صفحة الفريق.

### قبل العرض

1. قل إن فابللاين روبوتيكس شركة افتراضية.
2. قل إن كل شخص وكل رقم افتراضي.
3. افتح رابط صفحة الفريق في متصفح.

### اعرض الطبقة التنظيمية

1. افتح عرض `org` — المخطط التنظيمي.
2. اعرض المؤسسة الأم في الجذر — نوعها شركة، ورئيسها لينا سيد، وعدد أعضائها ومشرفيها في الصف.
3. اعرض قسم ممارسات المؤسسة والفرعين الشمالي والخليج تحتها — لكل منها `unit_kind` مختلف.
4. افتح الوحدة المؤسسية — قسما الرؤية والرسالة فيها.
5. افتح عرض `people`.
6. اعرض أن كل شخص يذكر وحدته بالاسم مع المسمى الوظيفي فيها، ومديره، ومرؤوسيه المباشرين، وبريده الإلكتروني.

### اعرض شجرة الاستراتيجية

1. افتح عرض `strategy` — الشجرة.
2. افتح `ST-0001`، دورة فابللاين لعام 2026.
3. اعرض الركائز الثلاث الموزونة تحتها.
4. افتح `ST-0100`، ركيزة المشاريع التجريبية في المدن.
5. اعرض الهدف الاستراتيجي `ST-0200` تحت الركيزة.
6. اعرض الهدفين `ST-0300` و`ST-0301` تحت الهدف الاستراتيجي.
7. افتح الهدف `ST-0300`.
8. افتح مؤشرات `ST-0310` — المقياس: الأساس، والهدف، والوحدة، والقيمة المرصودة.
9. افتح هدف الفرع `ST-0305` تحت وحدة الشمال.
10. اعرض مؤشرات `ST-0315` وحافته `contributes_to` إلى `ST-0300` مع وزنها.
11. افتح المبادرة `ST-0400`.
12. اعرض سلسلة الآباء منها إلى الدورة.

### اعرض عرض الفرع

1. نادِ عرض `strategy` مع `unit=ST-0602` (الفرع الشمالي).
2. اعرض أن الشجرة تحمل الآن جزء الفرع الشمالي فقط، مع التقدم.
3. نادِه مجددًا مع `unit=ST-0603` لفرع الخليج.
4. افتح لوحة `initiatives` — المسارات هي الوحدات المسؤولة.
5. افتح عرض `scorecard` — المؤشرات مع القيمة مقابل الهدف.

### اللحظة المباشرة — رئيس الفرع يعتمد هدفًا

1. افتح الهدف `ST-0304`، هدف الخليج المسودة للمشاريع التجريبية.
2. قل إنه يجيب إلى وحدة فرع الخليج.
3. اعتمده `as` عمر فارس (`ST-9007`)، معتمد وحدة الخليج.
4. اعرض أن الهدف أصبح نشطًا.
5. اختياري — إثبات معاكس: حاول اعتماد هدف مسودة `as` شخص من وحدة
   أخرى — ترفضه النواة.

### اللحظة المباشرة — الوكيل يسجل متابعة

1. افتح المتابعة `ST-0500`.
2. قل إنها معتمدة وجاهزة.
3. ابدأ جلسة وكيل واحدة على نسخة العرض. استخدم منفذ العرض المطبوع أو سطر التصدير المطبوع `demo shell`.
4. أعط الوكيل هذا التوجيه:

   > Claim ST-0500. Record 4 active city pilots in Results. Add one short
   > learning in Learnings. Submit the check-in for review.

   أو أعطه التوجيه العربي:

   > طالب بـ ST-0500. سجل 4 مشاريع تجريبية نشطة في Results. أضف درسًا قصيرًا في Learnings. أرسل المتابعة إلى المراجعة.

5. انتظر بينما يطالب الوكيل بـ `ST-0500`.
6. راقب البطاقة وهي تنتقل إلى التنفيذ على اللوحة.
7. راقب البطاقة وهي تنتقل إلى المراجعة عندما يرسلها الوكيل.
8. افتح `ST-0500` بوصفك الإنسان.
9. اقرأ النتيجة المسجلة.
10. اعتمد العمل على اللوحة بفعل القبول.
11. اعرض أن البطاقة أصبحت محققة.

### اختم العرض

1. قل إن بوابة الإنسان بقيت مع الإنسان — وبوابة الفرع بقيت مع الفرع.
2. قل إن الوكيل نفذ عمل القياس.
3. قل إن المحرك نفسه حمل الطبقة التنظيمية، والشجرة، والملاك، والدليل،
   والعروض، والاعتمادات.
4. افتح `README.md` إذا سأل الجمهور عن بنى الاستراتيجية التي ما زالت فجوات في النواة.
