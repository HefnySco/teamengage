# Focus demo script — سيناريو عرض تركيز

Use this script when you show the demo.

استخدم هذا السيناريو عندما تعرض النموذج.

## English

1. Run `te demo focus --reset`.
2. Run the printed `demo shell` export line in the terminal used for `te` commands.
3. Open the team page link that the command prints, then the Focus view.
4. Open `GET /api/now?ws=demo_focus` (or the Now? card on the focus screen). Show ITM-0002 — "Overdue by 3 days." Explain the order: the marked priority first (now before soon before later), a future `start_on` stays out (ITM-0008 starts tomorrow), then overdue, due today, waiting on you, and what fits your minutes.
5. Open ITM-0001 in the inbox. Run `te approve ITM-0001 --ws demo_focus`. Show it land in "to do".
6. Run `te claim ITM-0001 --ws demo_focus`. Show it move to "doing" — that claim is the "focus" lever.
7. Park it on someone else: POST `/api/items/ITM-0001/focus` with `{"op":"wait","for":"Sara"}`. Show the status become "waiting" and `for: Sara` appear — the item leaves the Now? pick because it is not the human's move.
8. Bring it back: POST the same endpoint with `{"op":"start"}` after `te answer ITM-0001 ...`, or simply `te release ITM-0001 --ws demo_focus` to park it back to "to do" with the started mark.
9. Finish it: `te done ITM-0001 --ws demo_focus`. Show "done". Then `te draft ITM-0001 --ws demo_focus` to reopen it to the inbox — every status is reachable by the human alone.
10. Open the `waiting` view — ITM-0004 waits on the human ("Waiting on you for 6 days" in Now?), ITM-0005 waits on Sara.
11. Open the `by_role` board — one lane per role: support, analyst, ba, answers.
12. Finish the repeating item: `te done ITM-0008 --ws demo_focus`. Wait for the demo daemon sweep — show FS-0001 in the inbox: ITM-0008's `repeat: 1d` spawned exactly one next occurrence with `start_on`/`due` moved a day forward, and the old item's `repeated_at` is the once-only witness.
13. Run `te validate --ws demo_focus`. Show that there is no error.

Reset the demo with `te demo focus --reset` before a second presentation.

## العربية

1. شغّل `te demo focus --reset`.
2. نفّذ سطر التصدير `demo shell` المطبوع في الطرفية المستخدمة لأوامر `te`.
3. افتح رابط صفحة الفريق الذي يطبعه الأمر، ثم عرض التركيز.
4. افتح `GET /api/now?ws=demo_focus` (أو بطاقة "الآن؟" في شاشة التركيز). اعرض ITM-0002 — "متأخر بثلاثة أيام". اشرح الترتيب: الأولوية المحددة أولاً (الآن قبل قريبًا قبل لاحقًا)، وتاريخ بداية مستقبلي يبقى خارج الاختيار (ITM-0008 يبدأ غدًا)، ثم المتأخر، المستحق اليوم، ما ينتظرك، وما يناسب دقائقك.
5. افتح ITM-0001 في الوارد. شغّل `te approve ITM-0001 --ws demo_focus`. اعرض انتقاله إلى "المهام".
6. شغّل `te claim ITM-0001 --ws demo_focus`. اعرض انتقاله إلى "قيد التنفيذ" — هذا الاستلام هو ذراع "ركّز".
7. أوقفه على شخص آخر: أرسل `POST /api/items/ITM-0001/focus` مع `{"op":"wait","for":"Sara"}`. اعرض الحالة "انتظار" وظهور `for: Sara` — يغادر العنصر اختيار "الآن؟" لأنه ليس دور الإنسان.
8. أعده: أرسل نفس النهاية مع `{"op":"start"}` بعد `te answer ITM-0001 ...`، أو فقط `te release ITM-0001 --ws demo_focus` لإعادته إلى "المهام" مع علامة البدء.
9. أنهِه: `te done ITM-0001 --ws demo_focus`. اعرض "منجز". ثم `te draft ITM-0001 --ws demo_focus` لإعادته إلى الوارد — كل حالة يصلها الإنسان وحده.
10. افتح عرض `waiting` — ITM-0004 ينتظر الإنسان ("ينتظرك منذ 6 أيام" في "الآن؟")، وITM-0005 ينتظر سارة.
11. افتح لوحة `by_role` — مسار لكل دور: الدعم، المحلل، محلل الأعمال، الإجابات.
12. أنهِ العنصر المتكرر: `te done ITM-0008 --ws demo_focus`. انتظر مسح خادم النموذج — اعرض FS-0001 في الوارد: `repeat: 1d` أنشأ التكرار التالي مرة واحدة فقط مع تقدّم `start_on`/`due` يومًا واحدًا، و`repeated_at` على العنصر القديم هو شاهد الحدوث مرة واحدة.
13. شغّل `te validate --ws demo_focus`. اعرض عدم وجود خطأ.

أعد ضبط النموذج مع `te demo focus --reset` قبل العرض الثاني.
