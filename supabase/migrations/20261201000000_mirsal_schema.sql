-- مِرسال: مخطط قاعدة البيانات على Supabase
-- profiles / chats / chat_members / messages + RLS + دوال RPC + تخزين الصور

-- ========== الجداول ==========
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9_.]{3,24}$'),
  name text not null check (char_length(name) between 1 and 40),
  color text not null default '#6c5ce7',
  about text not null default 'مرحبًا! أنا أستخدم مِرسال.' check (char_length(about) <= 140),
  last_seen timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table public.chats (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in ('dm', 'group')),
  name text check (name is null or char_length(name) between 1 and 50),
  dm_key text unique,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now()
);

create table public.chat_members (
  chat_id uuid not null references public.chats (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  joined_at timestamptz not null default now(),
  last_read_at timestamptz not null default now(),
  last_delivered_at timestamptz not null default now(),
  primary key (chat_id, user_id)
);
create index chat_members_user_idx on public.chat_members (user_id);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats (id) on delete cascade,
  sender_id uuid references public.profiles (id) on delete set null,
  body text not null default '' check (char_length(body) <= 4000),
  image_path text,
  reply_to uuid references public.messages (id) on delete set null,
  is_system boolean not null default false,
  deleted boolean not null default false,
  created_at timestamptz not null default now()
);
create index messages_chat_created_idx on public.messages (chat_id, created_at desc);
create index messages_reply_to_idx on public.messages (reply_to);
create index chats_created_by_idx on public.chats (created_by);
create index messages_sender_idx on public.messages (sender_id);

-- ========== دوال مساعدة ==========
create or replace function public.is_member(p_chat uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.chat_members
    where chat_id = p_chat and user_id = (select auth.uid())
  );
$$;

-- إنشاء الملف الشخصي تلقائيًا عند التسجيل
create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  colors text[] := array['#e17055','#00b894','#0984e3','#6c5ce7','#e84393','#00cec9','#d63031','#a29bfe','#fdcb6e','#fab1a0'];
  v_username text := lower(coalesce(new.raw_user_meta_data ->> 'username', split_part(new.email, '@', 1)));
begin
  insert into public.profiles (id, username, name, color)
  values (
    new.id,
    v_username,
    coalesce(nullif(trim(new.raw_user_meta_data ->> 'name'), ''), v_username),
    colors[1 + floor(random() * array_length(colors, 1))::int]
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- هل اسم المستخدم محجوز؟ (متاح قبل تسجيل الدخول)
create or replace function public.username_taken(p_username text)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.profiles where username = lower(p_username));
$$;

-- ========== دوال RPC ==========
create or replace function public.get_or_create_dm(p_other uuid)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  v_key text;
  v_chat uuid;
begin
  if me is null then raise exception 'not authenticated'; end if;
  if p_other = me or not exists (select 1 from public.profiles where id = p_other) then
    raise exception 'invalid user';
  end if;
  v_key := least(me::text, p_other::text) || ':' || greatest(me::text, p_other::text);
  select id into v_chat from public.chats where dm_key = v_key;
  if v_chat is null then
    insert into public.chats (type, dm_key, created_by) values ('dm', v_key, me)
    on conflict (dm_key) do nothing
    returning id into v_chat;
    if v_chat is null then
      select id into v_chat from public.chats where dm_key = v_key;
    else
      insert into public.chat_members (chat_id, user_id) values (v_chat, me), (v_chat, p_other);
    end if;
  end if;
  return v_chat;
end;
$$;

create or replace function public.create_group(p_name text, p_members uuid[])
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  v_chat uuid;
  v_name text := trim(p_name);
begin
  if me is null then raise exception 'not authenticated'; end if;
  if v_name = '' then raise exception 'group name required'; end if;
  insert into public.chats (type, name, created_by) values ('group', v_name, me) returning id into v_chat;
  insert into public.chat_members (chat_id, user_id)
    select v_chat, p.id from public.profiles p
    where p.id = me or p.id = any (p_members)
  on conflict do nothing;
  insert into public.messages (chat_id, sender_id, body, is_system)
    select v_chat, me, 'أنشأ ' || name || ' المجموعة «' || v_name || '»', true
    from public.profiles where id = me;
  return v_chat;
end;
$$;

create or replace function public.delete_message(p_id uuid)
returns void
language sql security definer set search_path = ''
as $$
  update public.messages
  set deleted = true, body = '', image_path = null, reply_to = null
  where id = p_id and sender_id = (select auth.uid()) and not is_system;
$$;

create or replace function public.mark_read(p_chat uuid)
returns void
language sql security definer set search_path = ''
as $$
  update public.chat_members
  set last_read_at = now(), last_delivered_at = now()
  where chat_id = p_chat and user_id = (select auth.uid());
$$;

create or replace function public.mark_delivered()
returns void
language sql security definer set search_path = ''
as $$
  update public.chat_members
  set last_delivered_at = now()
  where user_id = (select auth.uid());
$$;

-- قائمة محادثاتي مع آخر رسالة وعدد غير المقروء
create or replace function public.my_chats()
returns table (
  id uuid, type text, name text, created_at timestamptz,
  members jsonb, last_message jsonb, unread int
)
language sql stable security invoker set search_path = ''
as $$
  select
    c.id, c.type, c.name, c.created_at,
    (select jsonb_agg(jsonb_build_object(
        'user_id', cm.user_id,
        'last_read_at', cm.last_read_at,
        'last_delivered_at', cm.last_delivered_at))
     from public.chat_members cm where cm.chat_id = c.id),
    (select to_jsonb(m) from public.messages m
     where m.chat_id = c.id order by m.created_at desc limit 1),
    (select count(*)::int from public.messages m
     where m.chat_id = c.id and not m.is_system
       and m.sender_id is distinct from (select auth.uid())
       and m.created_at > me.last_read_at)
  from public.chats c
  join public.chat_members me on me.chat_id = c.id and me.user_id = (select auth.uid());
$$;

-- ========== الصلاحيات ==========
revoke execute on function public.is_member(uuid), public.get_or_create_dm(uuid), public.create_group(text, uuid[]),
  public.delete_message(uuid), public.mark_read(uuid), public.mark_delivered(), public.my_chats(),
  public.handle_new_user(), public.username_taken(text) from public, anon;
grant execute on function public.is_member(uuid), public.get_or_create_dm(uuid), public.create_group(text, uuid[]),
  public.delete_message(uuid), public.mark_read(uuid), public.mark_delivered(), public.my_chats()
  to authenticated;
grant execute on function public.username_taken(text) to anon, authenticated;

-- ========== RLS ==========
alter table public.profiles enable row level security;
alter table public.chats enable row level security;
alter table public.chat_members enable row level security;
alter table public.messages enable row level security;

create policy "profiles readable by signed-in users" on public.profiles
  for select to authenticated using (true);
create policy "users update own profile" on public.profiles
  for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy "members read chats" on public.chats
  for select to authenticated using ((select public.is_member(id)));

create policy "members read memberships" on public.chat_members
  for select to authenticated using ((select public.is_member(chat_id)));

create policy "members read messages" on public.messages
  for select to authenticated using ((select public.is_member(chat_id)));
create policy "members send messages" on public.messages
  for insert to authenticated
  with check (
    sender_id = (select auth.uid())
    and not is_system and not deleted
    and (select public.is_member(chat_id))
  );

-- حصر تعديل الملف الشخصي على الحقول المسموح بها
revoke update on public.profiles from authenticated, anon;
grant update (name, about, last_seen) on public.profiles to authenticated;

-- ========== Realtime ==========
alter publication supabase_realtime add table public.messages, public.chat_members, public.profiles;

-- ========== تخزين الصور ==========
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('chat-images', 'chat-images', false, 5242880, array['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
on conflict (id) do nothing;

create policy "members read chat images" on storage.objects
  for select to authenticated
  using (bucket_id = 'chat-images' and (select public.is_member(((storage.foldername(name))[1])::uuid)));
create policy "members upload chat images" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'chat-images' and (select public.is_member(((storage.foldername(name))[1])::uuid)));
