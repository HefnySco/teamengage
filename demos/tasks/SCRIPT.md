# Tasks demo script — دليل عرض المهام

## English

This script shows three light coding tasks. Three coder agents work at the same time. One agent asks the human one question. A different model reviews each submission. The human accepts the finished work.

### Prepare the machine

1. Open `demos/tasks/machine.example.yaml`.
2. Check these settings:
   - `run.coder`: `devin -p --model swe-2-flash-medium --permission-mode accept-edits --`
   - `run.reviewer`: `claude -p "$TE_PROMPT" --model haiku --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep`
   - `run.concurrency`: `3`
   - `run.fix_rounds`: `1`
3. Keep the coder model and the reviewer model different.
4. Do not merge this file into `~/.teamengage/machine.yaml`. `te demo` copies it into the isolated demo instance.
5. Check `demos/tasks/.devin/config.json`. It allows only `Exec(node --test)`. This is the one shell permission the coder needs for the seed tests. Keep the coder in `accept-edits` mode.
6. Run `node --test` in `demos/tasks/repo`.
7. Expect four passing tests.

Say: "The seed project is small and green. The demo has its own machine settings, its own daemon, and a fast coder with a different fast reviewer."

### Present the demo

#### 1. Start the demo workspace

Do:

```bash
te demo tasks
```

If the demo already exists, do:

```bash
te demo tasks --reset
```

Expect the terminal to print:

- `demo 'tasks' ready`
- `workspace 'demo_tasks' registered in the demo instance — 3 items`
- a demo-home path
- a `demo shell` export line
- a team-page link on the demo instance

Copy the printed `demo shell` export line. Run it in the terminal that you use for `te` commands in this demo.

Say: "TeamEngage copied a complete tiny workspace. The workspace has a seed repo and three ready tasks. It runs in a separate demo daemon, so the real workspaces stay untouched."

Expected team page view: none yet. Open the link in the next step.

#### 2. Open the team page

Do: open the printed team-page link in the browser. If another workspace opens, select `demo_tasks` in the workspace menu.

Expected team page view:

- the developers room has no live coder seat
- the reviewers room has no live reviewer seat
- the dispatch front desk is off
- the front-desk queue is empty
- your desk says all clear

Say: "The three tasks are ready. No agent has started yet. The human gates are still on."

#### 3. Start three agents

Do:

```bash
te dispatch on --max 3 --ws demo_tasks
```

Run this command in the terminal that has the printed `demo shell` export. Without that export, `te` would talk to the real daemon. The short form `te dispatch on --max 3` also works because the demo instance has only this workspace.

Expected terminal view: dispatch is on with a maximum of three issues.

Expected team page view:

- the dispatch front desk turns on
- the front-desk queue first shows TD-0001, TD-0002 and TD-0003
- up to three coder holograms appear in the developers room
- the TD cards move from the front-desk queue to coder desks
- your desk stays clear at first

Say: "Now the daemon starts the coders. The tasks touch different files, so the overlap guard lets all three run together."

#### 4. Wait for the planned question

Do: watch the floor. Do not answer yet.

Expected team page view:

- TD-0003 moves to your desk as a question
- the question text is "Round displayed conversion results to 2 or to 3 decimals?"
- TD-0001 and TD-0002 stay with their coders, or move towards review
- your desk shows one question

Say: "This question is part of the demo. The agent stopped because the task told it to ask before editing."

#### 5. Answer the question on your desk

Do:

1. Select the lightning button on the TD-0003 question card.
2. Select `3 decimals` or `2 decimals`.
3. Select answer.
4. Confirm the answer.

Expected team page view:

- the TD-0003 question leaves your desk
- TD-0003 returns to a coder desk
- your desk question count returns to zero

Say: "The answer goes back to the same claim. The coder continues with the chosen precision."

#### 6. Watch the reviews

Do: watch the developers room, the reviewers room and your desk.

Expected team page view:

- finished coder seats clear their task cards
- reviewer holograms appear in the reviewers room
- TD cards move through review
- accept cards collect on your desk
- the AI review line shows the reviewer verdict on each accept card

Say: "The reviewer is a different model. It checks the evidence before the human accepts the work."

#### 7. Accept the three items

Do for each accept card:

1. Select the lightning button.
2. Read the AI review line.
3. Select accept.
4. Confirm the accept.

Expected team page view after each accept:

- the accept card leaves your desk
- the item becomes done
- the number of accept cards on your desk decreases by one

Expected team page view after all three accepts:

- TD-0001, TD-0002 and TD-0003 are done
- your desk says all clear
- no coder seat holds a TD card
- no reviewer seat holds a TD card

Say: "The human made the final decision. The demo used strict mode, so every accept stayed with the human."

#### 8. Stop dispatch

Do:

```bash
te dispatch off --ws demo_tasks
```

Run this command in the terminal that has the printed `demo shell` export. The short form `te dispatch off` also works because the demo instance has only this workspace.

Expected team page view:

- the dispatch front desk turns off
- no new agent starts
- your desk stays clear

Say: "The demo is complete. Dispatch is off, so no more agents start."

#### 9. Reset for the next run

Do:

```bash
te demo tasks --reset
```

Expected terminal view: the demo is ready again with three items.

Expected team page view after the reset and the demo-instance restart:

- the dispatch front desk is off
- the front-desk queue shows TD-0001, TD-0002 and TD-0003 again
- your desk says all clear

Say: "The reset recreates only the throwaway demo workspace and restarts only the demo instance. The tool installation, the real daemon, and the real workspaces stay unchanged."

## العربية

يعرض هذا الدليل ثلاث مهام برمجية خفيفة. تعمل ثلاثة وكلاء برمجة في الوقت نفسه. يسأل وكيل واحد الإنسان سؤالًا واحدًا. يراجع نموذج مختلف كل تسليم. يقبل الإنسان العمل المنتهي.

### إعداد الجهاز

1. افتح `demos/tasks/machine.example.yaml`.
2. تحقق من هذه الإعدادات:
   - `run.coder`: `devin -p --model swe-2-flash-medium --permission-mode accept-edits --`
   - `run.reviewer`: `claude -p "$TE_PROMPT" --model haiku --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep`
   - `run.concurrency`: `3`
   - `run.fix_rounds`: `1`
3. أبقِ نموذج المبرمج ونموذج المراجع مختلفين.
4. لا تدمج هذا الملف في `~/.teamengage/machine.yaml`. ينسخه `te demo` إلى نسخة العرض المعزولة.
5. تحقق من `demos/tasks/.devin/config.json`. يسمح فقط بـ `Exec(node --test)`. هذا هو إذن shell الوحيد الذي يحتاجه المبرمج لاختبارات البداية. أبقِ المبرمج في وضع `accept-edits`.
6. شغّل `node --test` في `demos/tasks/repo`.
7. توقّع أربعة اختبارات ناجحة.

قل: "مشروع البداية صغير وناجح. للعرض إعدادات جهاز خاصة، وعفريت خاص، ومبرمج سريع مع مراجع سريع مختلف."

### تقديم العرض

#### 1. ابدأ مساحة عمل العرض

نفّذ:

```bash
te demo tasks
```

إذا كان العرض موجودًا، نفّذ:

```bash
te demo tasks --reset
```

توقّع أن تطبع المحطة:

- `demo 'tasks' ready`
- `workspace 'demo_tasks' registered in the demo instance — 3 items`
- مسار home الخاص بالعرض
- سطر تصدير `demo shell`
- رابط صفحة الفريق على نسخة العرض

انسخ سطر تصدير `demo shell` المطبوع. شغّله في المحطة التي تستخدمها لأوامر `te` في هذا العرض.

قل: "نسخ TeamEngage مساحة عمل صغيرة كاملة. تحتوي مساحة العمل على مستودع بداية وثلاث مهام جاهزة. تعمل في عفريت عرض منفصل، لذلك تبقى مساحات العمل الحقيقية دون تغيير."

عرض صفحة الفريق المتوقع: لا شيء بعد. افتح الرابط في الخطوة التالية.

#### 2. افتح صفحة الفريق

نفّذ: افتح رابط صفحة الفريق المطبوع في المتصفح. إذا فتحت مساحة عمل أخرى، اختر `demo_tasks` في قائمة مساحات العمل.

عرض صفحة الفريق المتوقع:

- لا توجد مقاعد مبرمجين نشطة في غرفة المطورين
- لا توجد مقاعد مراجعين نشطة في غرفة المراجعين
- مكتب استقبال dispatch مطفأ
- طابور مكتب الاستقبال فارغ
- مكتبك يقول all clear

قل: "المهام الثلاث جاهزة. لم يبدأ أي وكيل بعد. بوابات الإنسان ما زالت تعمل."

#### 3. شغّل ثلاثة وكلاء

نفّذ:

```bash
te dispatch on --max 3 --ws demo_tasks
```

شغّل هذا الأمر في المحطة التي تحتوي على تصدير `demo shell` المطبوع. من دون هذا التصدير، يتحدث `te` مع العفريت الحقيقي. الشكل القصير `te dispatch on --max 3` يعمل أيضًا لأن نسخة العرض تحتوي على مساحة العمل هذه فقط.

عرض المحطة المتوقع: dispatch يعمل بحد أقصى ثلاث مسائل.

عرض صفحة الفريق المتوقع:

- مكتب استقبال dispatch يعمل
- يعرض طابور مكتب الاستقبال أولًا TD-0001 وTD-0002 وTD-0003
- تظهر إلى ثلاث صور مجسمة للمبرمجين في غرفة المطورين
- تتحرك بطاقات TD من طابور مكتب الاستقبال إلى مكاتب المبرمجين
- يبقى مكتبك خاليًا في البداية

قل: "الآن يبدأ العفريت المبرمجين. تلمس المهام ملفات مختلفة، لذلك يسمح حارس التداخل بتشغيل الثلاثة معًا."

#### 4. انتظر السؤال المخطط

نفّذ: راقب الأرضية. لا تُجب بعد.

عرض صفحة الفريق المتوقع:

- ينتقل TD-0003 إلى مكتبك كسؤال
- نص السؤال هو "Round displayed conversion results to 2 or to 3 decimals?"
- يبقى TD-0001 وTD-0002 مع مبرمجيهما، أو يتحركان نحو المراجعة
- يعرض مكتبك سؤالًا واحدًا

قل: "هذا السؤال جزء من العرض. توقف الوكيل لأن المهمة طلبت منه أن يسأل قبل التحرير."

#### 5. أجب عن السؤال من مكتبك

نفّذ:

1. اختر زر البرق على بطاقة سؤال TD-0003.
2. اختر `3 decimals` أو `2 decimals`.
3. اختر answer.
4. أكّد الجواب.

عرض صفحة الفريق المتوقع:

- يغادر سؤال TD-0003 مكتبك
- يعود TD-0003 إلى مكتب مبرمج
- يعود عدد أسئلة مكتبك إلى صفر

قل: "يعود الجواب إلى الحجز نفسه. يتابع المبرمج بالدقة المختارة."

#### 6. راقب المراجعات

نفّذ: راقب غرفة المطورين وغرفة المراجعين ومكتبك.

عرض صفحة الفريق المتوقع:

- مقاعد المبرمجين المنتهية تزيل بطاقات مهامها
- تظهر صور مجسمة للمراجعين في غرفة المراجعين
- تتحرك بطاقات TD خلال المراجعة
- تتجمع بطاقات القبول على مكتبك
- يعرض سطر مراجعة AI حكم المراجع على كل بطاقة قبول

قل: "المراجع نموذج مختلف. يفحص الدليل قبل أن يقبل الإنسان العمل."

#### 7. اقبل العناصر الثلاثة

نفّذ لكل بطاقة قبول:

1. اختر زر البرق.
2. اقرأ سطر مراجعة AI.
3. اختر accept.
4. أكّد القبول.

عرض صفحة الفريق المتوقع بعد كل قبول:

- تغادر بطاقة القبول مكتبك
- يصبح العنصر منجزًا
- ينخفض عدد بطاقات القبول على مكتبك واحدًا

عرض صفحة الفريق المتوقع بعد القبول الثالث:

- تصبح TD-0001 وTD-0002 وTD-0003 منجزة
- يقول مكتبك all clear
- لا يحمل أي مقعد مبرمج بطاقة TD
- لا يحمل أي مقعد مراجع بطاقة TD

قل: "اتخذ الإنسان القرار الأخير. استخدم العرض الوضع strict، لذلك بقي كل قبول مع الإنسان."

#### 8. أوقف dispatch

نفّذ:

```bash
te dispatch off --ws demo_tasks
```

شغّل هذا الأمر في المحطة التي تحتوي على تصدير `demo shell` المطبوع. الشكل القصير `te dispatch off` يعمل أيضًا لأن نسخة العرض تحتوي على مساحة العمل هذه فقط.

عرض صفحة الفريق المتوقع:

- مكتب استقبال dispatch ينطفئ
- لا يبدأ وكيل جديد
- يبقى مكتبك خاليًا

قل: "اكتمل العرض. dispatch مطفأ، لذلك لا يبدأ المزيد من الوكلاء."

#### 9. أعد الضبط للتشغيل التالي

نفّذ:

```bash
te demo tasks --reset
```

عرض المحطة المتوقع: يصبح العرض جاهزًا مرة أخرى بثلاث مهام.

عرض صفحة الفريق المتوقع بعد إعادة الضبط وإعادة تشغيل نسخة العرض:

- مكتب استقبال dispatch مطفأ
- يعرض طابور مكتب الاستقبال TD-0001 وTD-0002 وTD-0003 مرة أخرى
- يقول مكتبك all clear

قل: "تعيد إعادة الضبط إنشاء مساحة عمل العرض المؤقتة فقط وتعيد تشغيل نسخة العرض فقط. يبقى تثبيت الأداة والعفريت الحقيقي ومساحات العمل الحقيقية دون تغيير."
