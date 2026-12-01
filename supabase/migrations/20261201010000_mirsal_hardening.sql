-- مِرسال: تقوية الأمان بعد مراجعة Security Advisor
-- 1) نقل الدوال الداخلية إلى مخطط private غير مكشوف عبر الـ API
-- 2) جعل قناة الحضور/الكتابة خاصة بالمستخدمين المسجّلين فقط

create schema if not exists private;
grant usage on schema private to authenticated;

-- السياسات والمشغّلات تشير إلى الدوال بالمعرّف الداخلي، فتبقى تعمل بعد النقل
alter function public.is_member(uuid) set schema private;
alter function public.handle_new_user() set schema private;

revoke execute on function private.handle_new_user() from public, anon, authenticated;
revoke execute on function private.is_member(uuid) from public, anon;
grant execute on function private.is_member(uuid) to authenticated;

-- قناة lobby الخاصة (الحضور + مؤشر الكتابة): للمستخدمين المسجّلين فقط
create policy "signed-in users receive lobby" on realtime.messages
  for select to authenticated
  using ((select realtime.topic()) = 'lobby');

create policy "signed-in users send to lobby" on realtime.messages
  for insert to authenticated
  with check ((select realtime.topic()) = 'lobby');
