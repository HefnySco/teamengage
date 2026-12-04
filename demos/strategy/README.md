# Strategy demo — Fableline Robotics / عرض الاستراتيجية — فابللاين روبوتيكس

## English

This demo is a complete fictional company strategy workspace. It uses the
pack at `demos/strategy/packs/strategy/pack.yaml` (v0.2) through the
workspace line `packs: [teamengage, strategy]`. It does not use the old
strategy fork.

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

- an org layer: one corporate unit, two branches and eight fictional people;
- one active cycle for Fableline Robotics;
- three weighted pillars under the cycle;
- strategic goals under the pillars, plain goals under them and `kpi`
  measures under the goals — a goal carries no measure fields; the `kpi`
  type owns the target, the cadence and the observed value;
- branch goals that `contributes_to` a corporate goal with a weight on the
  edge;
- initiatives marked `executor: agent` or `executor: human`;
- check-ins under kpis, with scope and accountable unit inherited down
  the tree;
- one drafted branch goal and its drafted kpi that wait for their unit's
  approver;
- one active guideline whose review question reaches work in scope;
- five pack views: the strategy tree, the org chart, the branch board, the
  people list and the kpi scorecard.

### Constructs the demo uses

The demo uses the SV1–SV6 kernel constructs:

- pack document files and type-owned sections;
- type classes — entity, container and work (SV1);
- the `parent` tree with per-source-type `shape` rules, roll-up, pause and
  `rollup.weight` for weighted progress (SV2, SV4);
- `inherits_down` — a node with no own `unit` or `scope` takes the nearest
  ancestors' values through `part_of` (SV3);
- `unit_approver` approval — a goal or a kpi is approved by a person named
  in its accountable unit's `approvers`; a person of another unit is
  refused (SV5);
- pack `views:` — tree, board, list and scorecard query shapes (SV6);
- key-resolved owner references;
- date-driven flags and check-in recurrence declarations;
- static spawn templates;
- observed `kpi_value` sightings with bounded history;
- inherited review questions through `applies_to`;
- human approval and accept gates.

### Gap constructs left out

The pack keeps each unsupported construct as a `# GAP:` comment. This demo
leaves every one of them out:

| Gap | Left out of the demo |
| --- | --- |
| `gap-per-type-fields` | No discriminator or per-type measure shape is used. Every kpi value is numeric and `measure_unit` carries the meaning. |
| `gap-derived-metrics` | No automatic attainment, pillar score or cycle score is used. The cycle scorecard is written narrative. |
| `gap-spawn-parent` | No source interpolation or automatic parent edge is used in spawn templates. Templates are static. |
| `gap-period-keyed-observed` | No period key is stored in observed kpi values. Period identity stays on check-in documents. |

### Note about the start command

`te demo` counts files under `items/` in its ready message. This pack keeps
its seed documents in the type folders that the pack declares, such as
`cycles/`, `pillars/` and `initiatives/`. The count can therefore say zero
while the board shows the full strategy tree.

## العربية

هذا العرض هو مساحة عمل استراتيجية كاملة لشركة افتراضية. يستخدم الحزمة في
`demos/strategy/packs/strategy/pack.yaml` (الإصدار 0.2) من خلال السطر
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

- طبقة تنظيمية: وحدة مؤسسية واحدة، وفرعان، وثمانية أشخاص افتراضيين؛
- دورة نشطة واحدة لفابللاين روبوتيكس؛
- ثلاث ركائز موزونة تحت الدورة؛
- أهداف استراتيجية تحت الركائز وأهداف عادية تحتها ومؤشرات `kpi` تحت
  الأهداف — الهدف لا يحمل حقول قياس؛ نوع `kpi` يملك القيمة المستهدفة
  والإيقاع والقيمة المرصودة؛
- أهداف فروع `contributes_to` هدفًا مؤسسيًا بوزن على الحافة؛
- مبادرات تحمل `executor: agent` أو `executor: human`؛
- متابعات تحت المؤشرات، مع وراثة النطاق والوحدة المسؤولة عبر الشجرة؛
- هدف فرع واحد ومؤشره في حالة مسودة ينتظران معتمد وحدتهما؛
- قاعدة إرشادية نشطة يصل سؤال مراجعتها إلى العمل داخل النطاق؛
- خمس عروض للحزمة: شجرة الاستراتيجية، والمخطط التنظيمي، ولوحة الفروع،
  وقائمة الأشخاص، وبطاقة أداء المؤشرات.

### البنى التي يستخدمها العرض

يستخدم العرض بنى النواة SV1–SV6:

- ملفات وثائق الحزمة وأقسام تملكها الأنواع؛
- أصناف الأنواع — كيان وحاوية وعمل (SV1)؛
- شجرة `parent` مع قواعد `shape` لكل نوع مصدر، والتجميع والإيقاف و
  `rollup.weight` للتقدم الموزون (SV2 وSV4)؛
- `inherits_down` — العقدة التي بلا `unit` أو `scope` خاص تأخذ قيم أقرب
  الأسلاف عبر `part_of` (SV3)؛
- اعتماد `unit_approver` — يعتمد الهدف أو المؤشر شخص مذكور في `approvers`
  وحدته المسؤولة؛ ويُرفض شخص من وحدة أخرى (SV5)؛
- `views:` الحزمة — أشكال استعلام شجرة ولوحة وقائمة وبطاقة أداء (SV6)؛
- مراجع المالك المحلولة بالمفاتيح؛
- أعلام يحركها التاريخ وإعلانات تكرار المتابعة؛
- قوالب توليد ثابتة؛
- قيم `kpi_value` مرصودة لها تاريخ محدود؛
- أسئلة مراجعة موروثة من خلال `applies_to`؛
- بوابات اعتماد الإنسان وقبوله.

### بنى الفجوات المتروكة خارج العرض

تحتفظ الحزمة بكل بنية غير مدعومة في تعليق `# GAP:`. يترك هذا العرض كل واحدة منها خارجًا:

| الفجوة | المتروك خارج العرض |
| --- | --- |
| `gap-per-type-fields` | لا يستخدم مميز أو شكل قيمة لكل نوع مؤشر. كل قيمة مؤشر رقمية و`measure_unit` يحمل المعنى. |
| `gap-derived-metrics` | لا يستخدم تحققًا أو درجة ركيزة أو درجة دورة تلقائية. بطاقة أداء الدورة سرد مكتوب. |
| `gap-spawn-parent` | لا يستخدم إدخال المصدر أو حافة أب تلقائية في قوالب التوليد. القوالب ثابتة. |
| `gap-period-keyed-observed` | لا يخزن مفتاح فترة في قيم المؤشرات المرصودة. تبقى هوية الفترة في وثائق المتابعة. |

### ملاحظة عن أمر البدء

يعد `te demo` الملفات تحت `items/` في رسالة الجاهزية. تحتفظ هذه الحزمة
بوثائق البذور في مجلدات الأنواع التي تعلنها الحزمة، مثل `cycles/` و`pillars/`
و`initiatives/`. لذلك يمكن أن يقول العد صفرًا بينما تعرض اللوحة شجرة الاستراتيجية الكاملة.
