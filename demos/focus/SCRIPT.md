# Focus demo script — سيناريو عرض تركيز

Use this script when you show the demo.

استخدم هذا السيناريو عندما تعرض النموذج.

## English

1. Run `te demo focus --reset`.
2. Run the printed `demo shell` export line in the terminal used for `te` commands.
3. Open the team page link that the command prints, then the Focus view.
4. Open `GET /api/now?ws=demo_focus` (or the Now? card on the focus screen). Show CON-0001 — Sara's roadmap-deck email leads: an overdue reply joins the pick with `reply_by` read as its due date, so it outranks even the overdue item (ITM-0002 sits behind it). Explain the order: the marked priority first (now before soon before later), a future `start_on` stays out (ITM-0008 starts tomorrow), then overdue, due today, waiting on you, and what fits your minutes.
5. Open ITM-0001 in the inbox. Run `te approve ITM-0001 --ws demo_focus`. Show it land in "to do".
6. Run `te claim ITM-0001 --ws demo_focus`. Show it move to "doing" — that claim is the "focus" lever.
7. Park it on someone else: POST `/api/items/ITM-0001/focus` with `{"op":"wait","for":"Sara"}`. Show the status become "waiting" and `for: Sara` appear — the item leaves the Now? pick because it is not the human's move.
8. Bring it back: POST the same endpoint with `{"op":"start"}` after `te answer ITM-0001 ...`, or simply `te release ITM-0001 --ws demo_focus` to park it back to "to do" with the started mark.
9. Finish it: `te done ITM-0001 --ws demo_focus`. Show "done". Then `te draft ITM-0001 --ws demo_focus` to reopen it to the inbox — every status is reachable by the human alone.
10. Open the `waiting` view — ITM-0004 waits on the human ("Waiting on you for 6 days" in Now?), ITM-0005 waits on Sara.
11. Open the `by_role` board — one lane per role: support, analyst, ba, answers.
12. Open the `conversations` strip on the focus screen — four seeded threads: two emails (Sara's roadmap deck, Omar's steering notes), the Saturday-hike chat with Layla, and the roadmap 1:1 minutes with Omar. Open CON-0004 — the page shows the resolved participants, the raw transcript, and the `## Digest` witness; it is the thread the confirmed ITM-0012 ask came from.
13. Capture a thread — paste this email into the conversations paste form (or POST it to `/api/focus/conversations`):

    ```
    From: Omar <omar@focus.example>
    To: Me <me@focus.example>
    Subject: steering call slides
    Date: Thu, 10 Dec 2026 08:10:00 +0200

    Can you send me the steering-call slides before Friday noon? Two pages is enough.
    ```

    The addresses resolve against person keys — Omar lands on PER-0002; an address no card knows lands one draft person in the inbox (here "Me" — drop it; the human keeps no card for themselves). The new CON row shows `needs_reply`.
14. Run the digest — from the tool repo: `TE_URL=http://127.0.0.1:$TE_PORT node skills/te-focus-digest/digest.mjs <the id the capture printed>`. The local model takes a minute or two, then writes the `## Summary` on the conversation, a dated `## Timeline` line on each participant's card, draft asks in the inbox and `state` for who answers next. Nothing leaves the host — the default is the local teaboy endpoint; `digest_model: claude` in workspace.yaml sends the names and the whole transcript to Claude instead.
15. Confirm the asks — the digest reply lists them under `asks →`. `te approve <slug> --ws demo_focus` moves one to "to do"; open it — `source: CON-0005` links back to the thread and `about_person: Omar` lists it on his card under "I owe them".
16. Open the ask box — "What do I need from Sara and Layla?" answers in two groups: ITM-0005 waits on Sara, ITM-0011 on Layla. Then "What do I owe Omar?" — ITM-0012.
17. Open the reply queue — `GET /api/focus/replies`, or the queue rows on the focus screen. CON-0001 leads on "overdue by N days, colleague"; the captured thread follows with its own reason — the relation, a blocked item once its ask is confirmed, the wait age. Ask the box "Who should I answer first?" — the answer is the queue's first row.
18. Finish the repeating item: `te done ITM-0008 --ws demo_focus`. Wait for the demo daemon sweep — show FS-0001 in the inbox: ITM-0008's `repeat: 1d` spawned exactly one next occurrence with `start_on`/`due` moved a day forward, and the old item's `repeated_at` is the once-only witness.
19. Run `te validate --ws demo_focus`. Show that there is no error.

Reset the demo with `te demo focus --reset` before a second presentation.

## العربية

1. شغّل `te demo focus --reset`.
2. نفّذ سطر التصدير `demo shell` المطبوع في الطرفية المستخدمة لأوامر `te`.
3. افتح رابط صفحة الفريق الذي يطبعه الأمر، ثم عرض التركيز.
4. افتح `GET /api/now?ws=demo_focus` (أو بطاقة "الآن؟" في شاشة التركيز). اعرض CON-0001 — بريد سارة عن عرض خارطة الطريق يقود الاختيار: الرد المتأخر ينضم إلى الاختيار عبر `reply_by` المقروء كتاريخ استحقاق، فيتقدم حتى على العنصر المتأخر (ITM-0002 خلفه). اشرح الترتيب: الأولوية المحددة أولاً (الآن قبل قريبًا قبل لاحقًا)، وتاريخ بداية مستقبلي يبقى خارج الاختيار (ITM-0008 يبدأ غدًا)، ثم المتأخر، المستحق اليوم، ما ينتظرك، وما يناسب دقائقك.
5. افتح ITM-0001 في الوارد. شغّل `te approve ITM-0001 --ws demo_focus`. اعرض انتقاله إلى "المهام".
6. شغّل `te claim ITM-0001 --ws demo_focus`. اعرض انتقاله إلى "قيد التنفيذ" — هذا الاستلام هو ذراع "ركّز".
7. أوقفه على شخص آخر: أرسل `POST /api/items/ITM-0001/focus` مع `{"op":"wait","for":"Sara"}`. اعرض الحالة "انتظار" وظهور `for: Sara` — يغادر العنصر اختيار "الآن؟" لأنه ليس دور الإنسان.
8. أعده: أرسل نفس النهاية مع `{"op":"start"}` بعد `te answer ITM-0001 ...`، أو فقط `te release ITM-0001 --ws demo_focus` لإعادته إلى "المهام" مع علامة البدء.
9. أنهِه: `te done ITM-0001 --ws demo_focus`. اعرض "منجز". ثم `te draft ITM-0001 --ws demo_focus` لإعادته إلى الوارد — كل حالة يصلها الإنسان وحده.
10. افتح عرض `waiting` — ITM-0004 ينتظر الإنسان ("ينتظرك منذ 6 أيام" في "الآن؟")، وITM-0005 ينتظر سارة.
11. افتح لوحة `by_role` — مسار لكل دور: الدعم، المحلل، محلل الأعمال، الإجابات.
12. افتح شريط `conversations` في شاشة التركيز — أربع خيوط مزروعة: بريدان (عرض خارطة الطريق من سارة، ملاحظات التوجيه من عمر)، محادثة نزهة السبت مع ليلى، ومحاضر لقاء خارطة الطريق مع عمر. افتح CON-0004 — الصفحة تعرض المشاركين المحلولين، النص الخام، وشاهد `## Digest`؛ إنه الخيط الذي جاء منه طلب ITM-0012 المؤكد.
13. التقط خيطًا — ألصق هذا البريد في نموذج اللصق (أو أرسله إلى `/api/focus/conversations`):

    ```
    From: Omar <omar@focus.example>
    To: Me <me@focus.example>
    Subject: steering call slides
    Date: Thu, 10 Dec 2026 08:10:00 +0200

    Can you send me the steering-call slides before Friday noon? Two pages is enough.
    ```

    العناوين تحل على مفاتيح الأشخاص — عمر يصل إلى PER-0002؛ وعنوان لا تعرفه بطاقة يضع شخصًا مسودة في الوارد (هنا "Me" — احذفه؛ الإنسان لا يحتفظ ببطاقة لنفسه). صف CON الجديد يعرض `needs_reply`.
14. شغّل الهضم — من مستودع الأداة: `TE_URL=http://127.0.0.1:$TE_PORT node skills/te-focus-digest/digest.mjs <المعرف الذي طبعته اللقطة>`. النموذج المحلي يأخذ دقيقة أو دقيقتين، ثم يكتب `## Summary` على المحادثة، وسطر `## Timeline` مؤرخًا على بطاقة كل مشارك، وطلبات مسودة في الوارد، و`state` لمن يرد بعد ذلك. لا شيء يغادر الجهاز — الافتراضي هو نقطة نهاية teaboy المحلية؛ `digest_model: claude` في workspace.yaml يرسل الأسماء والنص الكامل إلى Claude بدلًا منه.
15. أكّد الطلبات — رد الهضم يعدّدها تحت `asks →`. `te approve <slug> --ws demo_focus` ينقل واحدًا إلى "المهام"؛ افتحه — `source: CON-0005` يربطه بالخيط و`about_person: Omar` يدرجه على بطاقته تحت "أنا مدين لهم".
16. افتح صندوق الأسئلة — "What do I need from Sara and Layla?" يجيب بمجموعتين: ITM-0005 ينتظر سارة، وITM-0011 ينتظر ليلى. ثم "What do I owe Omar?" — ITM-0012.
17. افتح قائمة الردود — `GET /api/focus/replies` أو صفوف القائمة في شاشة التركيز. CON-0001 يقود بـ"متأخر بأيام، زميل"؛ والخيط الملتقط يتبعه بسببه الخاص — العلاقة، عنصر محجوب بعد تأكيد طلبه، عمر الانتظار. اسأل الصندوق "Who should I answer first?" — الإجابة هي الصف الأول من القائمة.
18. أنهِ العنصر المتكرر: `te done ITM-0008 --ws demo_focus`. انتظر مسح خادم النموذج — اعرض FS-0001 في الوارد: `repeat: 1d` أنشأ التكرار التالي مرة واحدة فقط مع تقدّم `start_on`/`due` يومًا واحدًا، و`repeated_at` على العنصر القديم هو شاهد الحدوث مرة واحدة.
19. شغّل `te validate --ws demo_focus`. اعرض عدم وجود خطأ.

أعد ضبط النموذج مع `te demo focus --reset` قبل العرض الثاني.
