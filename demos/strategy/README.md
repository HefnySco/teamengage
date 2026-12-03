# Strategy demo — Fableline Robotics / عرض الاستراتيجية — فابللاين روبوتيكس

## English

This demo is a complete fictional company strategy workspace. It uses the
pack at `demos/strategy/packs/strategy/pack.yaml` through the workspace
line `packs: [teamengage, strategy]`. It does not use the old strategy fork.

Fableline Robotics, every person, every number and every fact in this demo
are fictional.

Run it:

```bash
te demo strategy
```

Then open the demo instance team page link that the command prints. Run the
printed `demo shell` export line before `te` commands or agent commands that
must talk to the demo. `SCRIPT.md` is the presenter path.

### What the demo shows

- one active cycle for Fableline Robotics;
- three weighted pillars under the cycle;
- strategic objectives under the pillars;
- KPI objectives with owners, baselines, targets and observed values;
- initiatives marked `executor: agent` or `executor: human`;
- one open check-in for the live human-approval moment;
- one active guideline whose review question reaches work in scope.

### Constructs the demo uses

The demo uses only constructs that load in the current kernel:

- pack document files and type-owned sections;
- the `parent` child relation with roll-up and pause behaviour;
- key-resolved owner and scope references;
- date-driven flags and check-in recurrence declarations;
- static spawn templates;
- observed values with bounded history;
- inherited review questions through `applies_to` and `scope`;
- human approval and accept gates.

### Gap constructs left out

The pack keeps each unsupported construct as a `# GAP:` comment. This demo
leaves every one of them out:

| Gap | Left out of the demo |
| --- | --- |
| `gap-tree-shape` | No typed tree endpoint or depth rule is used. The tree shape is data convention only. |
| `gap-transitive-scope` | No automatic descendant scope is used. Each initiative and check-in repeats its ancestor ids in `scope`. |
| `gap-weighted-rollup` | No weighted progress roll-up is used. Pillar weights are stored data only. |
| `gap-per-type-fields` | No discriminator or per-type KPI value shape is used. Every KPI value is numeric and `unit` carries the meaning. |
| `gap-derived-metrics` | No automatic attainment, pillar score or cycle score is used. The cycle scorecard is written narrative. |
| `gap-spawn-parent` | No source interpolation or automatic parent edge is used in spawn templates. Templates are static. |
| `gap-period-keyed-observed` | No period key is stored in observed KPI values. Period identity stays on check-in documents. |

### Note about the start command

`te demo` counts files under `items/` in its ready message. This pack keeps
its seed documents in the type folders that the pack declares, such as
`cycles/`, `pillars/` and `initiatives/`. The count can therefore say zero
while the board shows the full strategy tree.

## العربية

هذا العرض هو مساحة عمل استراتيجية كاملة لشركة افتراضية. يستخدم الحزمة في
`demos/strategy/packs/strategy/pack.yaml` من خلال السطر
`packs: [teamengage, strategy]` في مساحة العمل. لا يستخدم شوكة الاستراتيجية القديمة.

فابللاين روبوتيكس، وكل شخص، وكل رقم، وكل حقيقة في هذا العرض افتراضية.

شغّله:

```bash
te demo strategy
```

ثم افتح رابط صفحة الفريق الخاص بنسخة العرض الذي يطبعه الأمر. شغل سطر التصدير
المطبوع `demo shell` قبل أوامر `te` أو أوامر الوكيل التي يجب أن تتحدث إلى العرض.
ملف `SCRIPT.md` هو مسار مقدم العرض.

### ما يعرضه هذا العرض

- دورة نشطة واحدة لفابللاين روبوتيكس؛
- ثلاث ركائز موزونة تحت الدورة؛
- أهداف استراتيجية تحت الركائز؛
- أهداف مؤشرات أداء لها ملاك وقيم أساس وأهداف وقيم مرصودة؛
- مبادرات تحمل `executor: agent` أو `executor: human`؛
- متابعة واحدة مفتوحة للحظة اعتماد الإنسان المباشرة؛
- قاعدة إرشادية نشطة يصل سؤال مراجعتها إلى العمل داخل النطاق.

### البنى التي يستخدمها العرض

يستخدم العرض فقط بنى تعمل في النواة الحالية:

- ملفات وثائق الحزمة وأقسام تملكها الأنواع؛
- علاقة الابن `parent` مع سلوك التجميع والإيقاف؛
- مراجع المالك والنطاق المحلولة بالمفاتيح؛
- أعلام يحركها التاريخ وإعلانات تكرار المتابعة؛
- قوالب توليد ثابتة؛
- قيم مرصودة لها تاريخ محدود؛
- أسئلة مراجعة موروثة من خلال `applies_to` و`scope`؛
- بوابات اعتماد الإنسان وقبوله.

### بنى الفجوات المتروكة خارج العرض

تحتفظ الحزمة بكل بنية غير مدعومة في تعليق `# GAP:`. يترك هذا العرض كل واحدة منها خارجًا:

| الفجوة | المتروك خارج العرض |
| --- | --- |
| `gap-tree-shape` | لا تستخدم نقطة نهاية شجرة مكتوبة أو قاعدة عمق. شكل الشجرة اتفاق بيانات فقط. |
| `gap-transitive-scope` | لا يستخدم نطاقًا تلقائيًا للعناصر التابعة. تكرر كل مبادرة ومتابعة معرفات أسلافها في `scope`. |
| `gap-weighted-rollup` | لا يستخدم تجميع تقدم موزون. أوزان الركائز بيانات مخزنة فقط. |
| `gap-per-type-fields` | لا يستخدم مميز أو شكل قيمة مؤشر لكل نوع. كل قيمة مؤشر رقمية و`unit` يحمل المعنى. |
| `gap-derived-metrics` | لا يستخدم تحققًا أو درجة ركيزة أو درجة دورة تلقائية. بطاقة أداء الدورة سرد مكتوب. |
| `gap-spawn-parent` | لا يستخدم إدخال المصدر أو حافة أب تلقائية في قوالب التوليد. القوالب ثابتة. |
| `gap-period-keyed-observed` | لا يخزن مفتاح فترة في قيم مؤشرات الأداء المرصودة. تبقى هوية الفترة في وثائق المتابعة. |

### ملاحظة عن أمر البدء

يعد `te demo` الملفات تحت `items/` في رسالة الجاهزية. تحتفظ هذه الحزمة
بوثائق البذور في مجلدات الأنواع التي تعلنها الحزمة، مثل `cycles/` و`pillars/`
و`initiatives/`. لذلك يمكن أن يقول العد صفرًا بينما تعرض اللوحة شجرة الاستراتيجية الكاملة.
