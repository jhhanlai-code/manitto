begin;
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema manitto_private;
revoke all on schema manitto_private from public, anon, authenticated;

create table manitto_private.teachers (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table manitto_private.activities (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references manitto_private.teachers on delete cascade,
  legacy_id uuid,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  starts_on date, ends_on date, reveal_on date,
  created_at timestamptz not null default now(),
  config jsonb not null default '{}' check (jsonb_typeof(config)='object'),
  drawn boolean not null default false,
  revealed boolean not null default false,
  unique (owner_id, legacy_id),
  check (starts_on is null or ends_on is null or starts_on <= ends_on)
);
create index on manitto_private.activities (owner_id, created_at);
create table manitto_private.students (
  activity_id uuid references manitto_private.activities on delete cascade,
  id uuid not null,
  no integer not null check (no between 1 and 9999),
  name text not null check (char_length(btrim(name)) between 1 and 100),
  gender text not null default '' check (gender in ('','M','F')),
  excluded boolean not null default false,
  target_id uuid,
  confirmed_at timestamptz,
  pin_hash text,
  pin_version integer not null default 0,
  primary key (activity_id,id),
  unique (activity_id,no),
  unique (activity_id,target_id),
  foreign key (activity_id,target_id) references manitto_private.students (activity_id,id),
  check (target_id is null or (target_id <> id and not excluded))
);
create table manitto_private.sessions (
  activity_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  student_id uuid not null,
  expires_at timestamptz not null,
  primary key (activity_id,user_id),
  foreign key (activity_id,student_id) references manitto_private.students on delete cascade
);
create index on manitto_private.sessions (activity_id,student_id);
create table manitto_private.login_limits (
  activity_id uuid references manitto_private.activities on delete cascade,
  key text not null,
  period bigint not null,
  attempts integer not null default 0,
  primary key (activity_id,key)
);
create table manitto_private.missions (
  id uuid primary key default gen_random_uuid(),
  activity_id uuid not null references manitto_private.activities on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 120),
  content text not null default '' check (char_length(content) <= 2000),
  due_on date,
  legacy_done boolean not null default false,
  position integer not null default 0,
  unique (activity_id,id)
);
create index on manitto_private.missions (activity_id,position);
create table manitto_private.progress (
  id bigint generated always as identity primary key,
  activity_id uuid not null,
  student_id uuid not null,
  mission_id uuid not null,
  done boolean not null,
  note text not null check (char_length(note) <= 1000),
  created_at timestamptz not null default now(),
  foreign key (activity_id,student_id) references manitto_private.students on delete cascade,
  foreign key (activity_id,mission_id) references manitto_private.missions (activity_id,id) on delete cascade
);
create index on manitto_private.progress (activity_id,student_id,mission_id,id desc);
create table manitto_private.guesses (
  id bigint generated always as identity primary key,
  activity_id uuid not null,
  student_id uuid not null,
  suspect_id uuid not null,
  reason text not null check (char_length(reason) <= 1000),
  created_at timestamptz,
  foreign key (activity_id,student_id) references manitto_private.students on delete cascade,
  foreign key (activity_id,suspect_id) references manitto_private.students on delete cascade,
  check (student_id <> suspect_id)
);
create index on manitto_private.guesses (activity_id,student_id,id desc);

alter table manitto_private.teachers enable row level security;
alter table manitto_private.activities enable row level security;
alter table manitto_private.students enable row level security;
alter table manitto_private.sessions enable row level security;
alter table manitto_private.login_limits enable row level security;
alter table manitto_private.missions enable row level security;
alter table manitto_private.progress enable row level security;
alter table manitto_private.guesses enable row level security;
revoke all on all tables in schema manitto_private from public, anon, authenticated;

-- Only opaque revision counters go through Realtime.
create table public.manitto_sync (
  activity_id uuid references manitto_private.activities on delete cascade,
  audience text check (audience in ('student','teacher')),
  revision bigint not null default 0,
  primary key (activity_id,audience)
);
alter table public.manitto_sync enable row level security;
revoke all on public.manitto_sync from public, anon, authenticated;
grant select on public.manitto_sync to authenticated;
-- Supabase's publication can publish more operations. The application subscribes to UPDATE,
-- and applies authorization to the only data-carrying updates. Deleted keys contain no records.
alter publication supabase_realtime add table public.manitto_sync;

create function manitto_private.today() returns date
language sql stable set search_path = '' as $$ select (now() at time zone 'Asia/Seoul')::date $$;

create function manitto_private.teacher() returns uuid
language plpgsql stable set search_path = '' as $$
begin
  if coalesce(auth.jwt()->>'is_anonymous','true') <> 'false'
     or not exists (select 1 from manitto_private.teachers where user_id=auth.uid()) then
    raise exception '교사 계정으로 로그인해 주세요.' using errcode='42501';
  end if;
  return auth.uid();
end $$;

create function manitto_private.student(p_activity uuid) returns uuid
language sql stable set search_path = '' as $$
  select student_id from manitto_private.sessions
  where activity_id=p_activity and user_id=auth.uid() and expires_at>now()
  and auth.jwt()->>'is_anonymous'='true'
$$;

create function public.manitto_can_sync(p_activity uuid,p_audience text) returns boolean
language sql stable security definer set search_path = '' as $$
  select case p_audience
    when 'teacher' then auth.jwt()->>'is_anonymous'='false'
      and exists(select 1 from manitto_private.activities where id=p_activity and owner_id=auth.uid())
    when 'student' then manitto_private.student(p_activity) is not null
    else false end
$$;
create policy manitto_sync_access on public.manitto_sync for select to authenticated
  using (public.manitto_can_sync(activity_id,audience));

create function manitto_private.bump(p_activity uuid,p_audience text) returns void
language sql set search_path = '' as $$
  update public.manitto_sync set revision=revision+1 where activity_id=p_activity and audience=p_audience
$$;

-- Rejection sampling below 250 makes each decimal digit equally likely.
create function manitto_private.new_pin() returns text
language plpgsql volatile set search_path = '' as $$
declare result text := ''; bytes bytea; digit integer; idx integer;
begin
  while length(result)<10 loop
    bytes:=extensions.gen_random_bytes(16);
    for idx in 0..15 loop
      digit:=get_byte(bytes,idx);
      if digit<250 then result:=result||(digit%10)::text; end if;
      exit when length(result)=10;
    end loop;
  end loop;
  return result;
end $$;

create function manitto_private.set_pairs(p_activity uuid,p_pairs jsonb,p_check_rules boolean)
returns void language plpgsql set search_path = '' as $$
declare active_count integer; updated_count integer; rules jsonb; teacher_id uuid;
begin
  if jsonb_typeof(p_pairs) is distinct from 'object' then raise exception '추첨 결과 형식을 확인해 주세요.'; end if;
  select owner_id,config->'rules' into teacher_id,rules from manitto_private.activities where id=p_activity;
  select count(*) into active_count from manitto_private.students where activity_id=p_activity and not excluded;
  if active_count<2 or (select count(*) from jsonb_object_keys(p_pairs))<>active_count then
    raise exception '모든 참여자에게 비밀친구가 한 명씩 필요합니다.';
  end if;
  update manitto_private.students s set target_id=t.id
    from jsonb_each_text(p_pairs) p
    join manitto_private.students t on t.activity_id=p_activity and t.id=p.value::uuid and not t.excluded
    where s.activity_id=p_activity and s.id=p.key::uuid and not s.excluded;
  get diagnostics updated_count = row_count;
  if updated_count<>active_count then raise exception '활동에 속한 참여자 번호를 확인해 주세요.'; end if;
  if p_check_rules and exists (
    select 1 from manitto_private.students s
    join manitto_private.students t on t.activity_id=s.activity_id and t.id=s.target_id
    where s.activity_id=p_activity and (
      (active_count>2 and rules->>'mutual'='true' and t.target_id=s.id)
      or (rules->>'cross'='true' and (s.gender='' or t.gender='' or s.gender=t.gender))
      or exists(select 1 from jsonb_array_elements(rules->'blocked') pair
        where pair->>0=s.id::text and pair->>1=t.id::text)
      or exists(select 1 from jsonb_array_elements(rules->'fixed') pair
        where pair->>0=s.id::text and pair->>1<>t.id::text)
      or (rules->>'previous'='true' and exists(
        select 1 from manitto_private.activities old
        join manitto_private.students giver on giver.activity_id=old.id
        join manitto_private.students receiver on receiver.activity_id=old.id and receiver.id=giver.target_id
        where old.owner_id=teacher_id and old.id<>p_activity
          and (giver.id=s.id or (giver.no=s.no and giver.name=s.name))
          and (receiver.id=t.id or (receiver.no=t.no and receiver.name=t.name))))
    )
  ) then raise exception '저장된 추첨 제한 또는 이전 활동 결과와 일치하지 않습니다.'; end if;
  if p_check_rules and exists (
    select 1 from jsonb_array_elements(rules->'fixed') pair
    where not exists(select 1 from manitto_private.students s
      where s.activity_id=p_activity and s.id::text=pair->>0 and s.target_id::text=pair->>1)
  ) then raise exception '지정한 연결을 모두 포함해야 합니다.'; end if;
  update manitto_private.activities set drawn=true where id=p_activity;
end $$;

create function manitto_private.add_activity(p_owner uuid,p_data jsonb,p_legacy boolean) returns uuid
language plpgsql set search_path = '' as $$
declare activity uuid; legacy uuid; element jsonb; item_no bigint; entry record; roster jsonb;
  settings jsonb:=coalesce(p_data->'config','{}'); rules jsonb; kind text;
begin
  roster:=p_data->'students';
  if jsonb_typeof(roster) is distinct from 'array' or jsonb_array_length(roster)>100 then
    raise exception '명단 형식 또는 최대 인원 100명을 확인해 주세요.';
  end if;
  if octet_length(p_data::text)>1500000 then raise exception '활동 데이터가 너무 큽니다.'; end if;
  if jsonb_typeof(settings) is distinct from 'object' then raise exception '활동 설정 형식을 확인해 주세요.'; end if;
  rules:=coalesce(settings->'rules','{}');
  if jsonb_typeof(rules) is distinct from 'object' then raise exception '추첨 제한 형식을 확인해 주세요.'; end if;
  foreach kind in array array['blocked','fixed'] loop
    if rules ? kind then
      if jsonb_typeof(rules->kind) is distinct from 'array' or jsonb_array_length(rules->kind)>10000 then
        raise exception '추첨 제한 형식을 확인해 주세요.';
      end if;
      for element in select value from jsonb_array_elements(rules->kind) loop
        if jsonb_typeof(element) is distinct from 'array' or jsonb_array_length(element)<>2 or
          element->>0 is null or element->>1 is null or element->>0=element->>1 or
          not exists(select 1 from jsonb_array_elements(roster) s where s->>'id'=element->>0) or
          not exists(select 1 from jsonb_array_elements(roster) s where s->>'id'=element->>1) then
          raise exception '추첨 제한에 포함된 학생을 확인해 주세요.';
        end if;
      end loop;
    end if;
  end loop;
  if p_legacy then
    legacy:=(p_data->>'id')::uuid;
    if legacy is null then raise exception 'v1 활동 ID가 필요합니다.'; end if;
  end if;

  insert into manitto_private.activities(owner_id,legacy_id,name,starts_on,ends_on,reveal_on,config)
    values(p_owner,legacy,btrim(p_data->>'name'),nullif(p_data->>'start','')::date,
      nullif(p_data->>'end','')::date,nullif(p_data->>'publicDate','')::date,settings)
    on conflict(owner_id,legacy_id) do nothing returning id into activity;
  if activity is null then return null; end if;

  insert into manitto_private.students(activity_id,id,no,name,gender,excluded,confirmed_at)
    select activity,(s->>'id')::uuid,(s->>'no')::integer,btrim(s->>'name'),coalesce(s->>'gender',''),
      coalesce((s->>'exclude')::boolean,false),
      case when p_legacy and p_data->'confirmed'->>(s->>'id')='true' then now() end
    from jsonb_array_elements(roster) s;

  if p_legacy then
    if coalesce(p_data->'pairs','{}') <> '{}' then
      perform manitto_private.set_pairs(activity,p_data->'pairs',false);
    end if;
    for entry in select key,value from jsonb_each(coalesce(p_data->'guesses','{}')) loop
      insert into manitto_private.guesses(activity_id,student_id,suspect_id,reason)
        values(activity,entry.key::uuid,(entry.value->>'id')::uuid,coalesce(entry.value->>'reason',''));
    end loop;
  end if;
  if jsonb_array_length(coalesce(p_data->'missions','[]'))>100 then raise exception '미션은 활동당 최대 100개입니다.'; end if;
  for element,item_no in select value,ordinality from jsonb_array_elements(coalesce(p_data->'missions','[]')) with ordinality loop
    insert into manitto_private.missions(activity_id,title,content,due_on,legacy_done,position)
      values(activity,btrim(element->>'title'),coalesce(element->>'content',''),nullif(element->>'date','')::date,
        p_legacy and coalesce((element->>'done')::boolean,false),item_no);
  end loop;
  insert into public.manitto_sync(activity_id,audience) values (activity,'teacher'),(activity,'student');
  return activity;
end $$;

create function public.manitto_teacher_list() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owner uuid := manitto_private.teacher();
begin
  return coalesce((select jsonb_agg(to_jsonb(a)-'owner_id'-'config' order by created_at desc)
    from manitto_private.activities a where owner_id=owner),'[]');
end $$;

create function public.manitto_teacher_import(p_activities jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owner uuid := manitto_private.teacher(); item jsonb; imported integer:=0; skipped integer:=0;
begin
  if jsonb_typeof(p_activities) is distinct from 'array' or jsonb_array_length(p_activities) not between 1 and 100
      or octet_length(p_activities::text)>8000000 then raise exception '한 번에 100개 활동과 8MB까지 이관할 수 있습니다.'; end if;
  for item in select value from jsonb_array_elements(p_activities) loop
    if manitto_private.add_activity(owner,item,true) is null then skipped:=skipped+1; else imported:=imported+1; end if;
  end loop;
  return jsonb_build_object('imported',imported,'skipped',skipped);
end $$;

create function public.manitto_teacher_get(p_activity uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owner uuid := manitto_private.teacher(); activity manitto_private.activities;
begin
  select * into activity from manitto_private.activities where id=p_activity and owner_id=owner;
  if not found then raise exception '활동을 열 권한이 없습니다.' using errcode='42501'; end if;
  return jsonb_build_object(
    'activity',to_jsonb(activity)-'owner_id',
    'students',coalesce((select jsonb_agg(jsonb_build_object('id',id,'no',no,'name',name,'gender',gender,
      'exclude',excluded,'target_id',target_id,'confirmed_at',confirmed_at,'pin_version',pin_version) order by no)
      from manitto_private.students where activity_id=p_activity),'[]'),
    'missions',coalesce((select jsonb_agg(to_jsonb(m)-'activity_id' order by position) from manitto_private.missions m where activity_id=p_activity),'[]'),
    'progress',coalesce((select jsonb_agg(to_jsonb(p)-'activity_id' order by id desc) from manitto_private.progress p where activity_id=p_activity),'[]'),
    'guesses',coalesce((select jsonb_agg(to_jsonb(g)-'activity_id' order by id desc) from manitto_private.guesses g where activity_id=p_activity),'[]'),
    'previous',coalesce((select jsonb_agg(jsonb_build_array(s.id,t.id)) from manitto_private.students s
      join manitto_private.students t on t.activity_id=p_activity and t.id<>s.id and not t.excluded
      where s.activity_id=p_activity and not s.excluded and activity.config->'rules'->>'previous'='true' and exists(
        select 1 from manitto_private.activities a
        join manitto_private.students u on u.activity_id=a.id
        join manitto_private.students v on v.activity_id=a.id and v.id=u.target_id
        where a.id<>p_activity and a.owner_id=owner
          and (u.id=s.id or (u.no=s.no and u.name=s.name))
          and (v.id=t.id or (v.no=t.no and v.name=t.name)))),'[]'));
end $$;

create function public.manitto_teacher_write(p_action text,p_activity uuid,p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare owner uuid := manitto_private.teacher(); activity manitto_private.activities;
  person uuid; code text; cards jsonb:='[]'; mission uuid; card jsonb;
begin
  if octet_length(p_data::text)>1500000 then raise exception '요청이 너무 큽니다.'; end if;
  if p_action='create' then return to_jsonb(manitto_private.add_activity(owner,p_data,false)); end if;
  select * into activity from manitto_private.activities where id=p_activity and owner_id=owner for update;
  if not found then raise exception '활동을 수정할 권한이 없습니다.' using errcode='42501'; end if;
  case p_action
    when 'dates' then
      update manitto_private.activities set name=btrim(p_data->>'name'), starts_on=nullif(p_data->>'start','')::date,
        ends_on=nullif(p_data->>'end','')::date, reveal_on=nullif(p_data->>'publicDate','')::date where id=p_activity;
      perform manitto_private.bump(p_activity,'student');
    when 'draw' then
      if activity.drawn then raise exception '이미 확정된 추첨입니다.'; end if;
      perform 1 from manitto_private.teachers where user_id=owner for update;
      perform manitto_private.set_pairs(p_activity,p_data,true);
    when 'reveal' then
      if not activity.drawn then raise exception '먼저 추첨을 확정해 주세요.'; end if;
      if activity.reveal_on>manitto_private.today() then raise exception '아직 공개일이 되지 않았습니다.'; end if;
      update manitto_private.activities set revealed=true where id=p_activity;
      perform manitto_private.bump(p_activity,'student');
    when 'pins' then
      if not activity.drawn or jsonb_typeof(p_data) is distinct from 'array' or jsonb_array_length(p_data) not between 1 and 100 then
        raise exception '추첨을 확정하고 인쇄할 학생을 선택해 주세요.';
      end if;
      for card in select value from jsonb_array_elements(p_data) loop
        person:=(card->>'id')::uuid;
        code:=manitto_private.new_pin();
        update manitto_private.students set pin_hash=extensions.crypt(code,extensions.gen_salt('bf',8)), pin_version=pin_version+1
          where activity_id=p_activity and id=person and not excluded and target_id is not null
            and pin_version=(card->>'version')::integer;
        if not found then raise exception '선택한 학생 또는 PIN 발급 상태가 바뀌었습니다. 활동을 새로 고친 뒤 다시 시도해 주세요.'; end if;
        delete from manitto_private.sessions where activity_id=p_activity and student_id=person;
        delete from manitto_private.login_limits l using manitto_private.students s
          where s.activity_id=p_activity and s.id=person and l.activity_id=p_activity and l.key='n:'||s.no;
        cards:=cards||jsonb_build_object('id',person,'pin',code);
      end loop;
      perform manitto_private.bump(p_activity,'student');
      perform manitto_private.bump(p_activity,'teacher');
      return cards;
    when 'mission' then
      mission:=(p_data->>'id')::uuid;
      if mission is null then
        if (select count(*) from manitto_private.missions where activity_id=p_activity)>=100 then raise exception '미션은 활동당 최대 100개입니다.'; end if;
        insert into manitto_private.missions(activity_id,title,content,due_on,position)
          values(p_activity,btrim(p_data->>'title'),coalesce(p_data->>'content',''),nullif(p_data->>'date','')::date,
            coalesce((select max(position) from manitto_private.missions where activity_id=p_activity),0)+1);
      else
        update manitto_private.missions set title=btrim(p_data->>'title'),content=coalesce(p_data->>'content',''),
          due_on=nullif(p_data->>'date','')::date where activity_id=p_activity and id=mission;
        if not found then raise exception '활동의 미션을 찾을 수 없습니다.'; end if;
      end if;
      perform manitto_private.bump(p_activity,'student');
    when 'delete' then
      delete from manitto_private.activities where id=p_activity;
      return 'true';
    else raise exception '지원하지 않는 명령입니다.';
  end case;
  perform manitto_private.bump(p_activity,'teacher');
  return 'true';
end $$;

create function manitto_private.attempt(p_activity uuid,p_key text,p_max integer) returns boolean
language plpgsql set search_path = '' as $$
declare bucket bigint:=floor(extract(epoch from now())/900); num integer;
begin
  insert into manitto_private.login_limits as l(activity_id,key,period,attempts) values(p_activity,p_key,bucket,1)
  on conflict(activity_id,key) do update set period=excluded.period,
    attempts=case when l.period=excluded.period then least(l.attempts+1,p_max+1) else 1 end
  returning attempts into num;
  return num<=p_max;
end $$;

create function public.manitto_student_login(p_activity uuid,p_no integer,p_pin text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare person manitto_private.students; expected text;
begin
  if auth.uid() is null or coalesce(auth.jwt()->>'is_anonymous','false')<>'true'
    or p_no is null or p_no not between 1 and 9999 or p_pin is null or p_pin !~ '^[0-9]{10}$' then return false; end if;
  -- Serialize PIN reissues against login, including a login waiting on a rate-limit row.
  perform 1 from manitto_private.activities where id=p_activity and drawn for share;
  if not found then return false; end if;
  if not manitto_private.attempt(p_activity,'u:'||auth.uid(),15) then return false; end if;
  select * into person from manitto_private.students where activity_id=p_activity and no=p_no and not excluded;
  if not found then return false; end if;
  if not manitto_private.attempt(p_activity,'n:'||p_no,8) then return false; end if;
  expected:=coalesce(person.pin_hash,'$2a$08$abcdefghijklmnopqrstuuDcjDtTEdCZMcTncR2nXl1BuUNIfLf.C');
  if extensions.crypt(p_pin,expected) is distinct from person.pin_hash or person.pin_hash is null then return false; end if;
  delete from manitto_private.login_limits where activity_id=p_activity and key='n:'||p_no;
  insert into manitto_private.sessions(activity_id,user_id,student_id,expires_at)
    values(p_activity,auth.uid(),person.id,now()+interval '8 hours')
    on conflict(activity_id,user_id) do update set student_id=excluded.student_id,expires_at=excluded.expires_at;
  return true;
end $$;

create function public.manitto_student_get(p_activity uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare person uuid:=manitto_private.student(p_activity); activity manitto_private.activities; today date:=manitto_private.today();
begin
  if person is null then raise exception '학생 PIN으로 다시 로그인해 주세요.' using errcode='42501'; end if;
  select * into activity from manitto_private.activities where id=p_activity;
  return jsonb_build_object('activity',jsonb_build_object('name',activity.name,'starts_on',activity.starts_on,
    'ends_on',activity.ends_on,'reveal_on',activity.reveal_on,'hide',activity.config->'hide'),
    'student',(select jsonb_build_object('id',id,'no',no,'name',name) from manitto_private.students where activity_id=p_activity and id=person),
    'started',activity.starts_on is null or activity.starts_on<=today,
    'writable',(activity.starts_on is null or activity.starts_on<=today) and (activity.ends_on is null or activity.ends_on>=today),
    'revealed',case when activity.revealed and (activity.reveal_on is null or activity.reveal_on<=today) then
      (select jsonb_build_object('no',no,'name',name) from manitto_private.students where activity_id=p_activity and target_id=person) end,
    'choices',coalesce((select jsonb_agg(jsonb_build_object('id',id,'no',no,'name',name) order by no)
      from manitto_private.students where activity_id=p_activity and id<>person and not excluded and (activity.starts_on is null or activity.starts_on<=today)),'[]'),
    'missions',coalesce((select jsonb_agg(to_jsonb(m)-'activity_id'-'legacy_done' order by position)
      from manitto_private.missions m where activity_id=p_activity and (activity.starts_on is null or activity.starts_on<=today)),'[]'),
    'progress',coalesce((select jsonb_agg(to_jsonb(p)-'activity_id'-'student_id' order by id desc)
      from manitto_private.progress p where activity_id=p_activity and student_id=person),'[]'),
    'guesses',coalesce((select jsonb_agg(to_jsonb(g)-'activity_id'-'student_id' order by id desc)
      from manitto_private.guesses g where activity_id=p_activity and student_id=person),'[]'));
end $$;

create function public.manitto_student_write(p_action text,p_activity uuid,p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare person uuid; activity manitto_private.activities; ref uuid; today date:=manitto_private.today();
begin
  if p_action='logout' then
    delete from manitto_private.sessions where activity_id=p_activity and user_id=auth.uid();
    return 'true';
  end if;
  select * into activity from manitto_private.activities where id=p_activity for share;
  person:=manitto_private.student(p_activity);
  if person is null then raise exception '학생 PIN으로 다시 로그인해 주세요.' using errcode='42501'; end if;
  if activity.starts_on>today then raise exception '활동 시작일 이후 이용할 수 있습니다.'; end if;
  -- Serializes repeated progress submissions for the same student.
  perform 1 from manitto_private.students where activity_id=p_activity and id=person for update;
  if p_action='friend' then
    update manitto_private.students set confirmed_at=now() where activity_id=p_activity and id=person and confirmed_at is null;
    if found then perform manitto_private.bump(p_activity,'teacher'); end if;
    return (select jsonb_build_object('no',t.no,'name',t.name) from manitto_private.students s
      join manitto_private.students t on t.activity_id=s.activity_id and t.id=s.target_id
      where s.activity_id=p_activity and s.id=person);
  end if;
  if activity.ends_on<today then raise exception '활동 기록 기간이 끝났습니다.'; end if;
  case p_action
    when 'progress' then
      ref:=(p_data->>'mission_id')::uuid;
      if not exists(select 1 from manitto_private.missions where activity_id=p_activity and id=ref) then raise exception '활동의 미션을 찾을 수 없습니다.'; end if;
      if (select count(*) from manitto_private.progress where activity_id=p_activity and student_id=person)>=200 then
        raise exception '이 활동에서 저장할 수 있는 미션 기록 수를 초과했습니다.';
      end if;
      insert into manitto_private.progress(activity_id,student_id,mission_id,done,note)
        values(p_activity,person,ref,(p_data->>'done')::boolean,coalesce(p_data->>'note',''));
    when 'guess' then
      if activity.revealed and (activity.reveal_on is null or activity.reveal_on<=today) then raise exception '비밀친구 공개 후에는 추리를 추가할 수 없습니다.'; end if;
      ref:=(p_data->>'suspect_id')::uuid;
      if not exists(select 1 from manitto_private.students where activity_id=p_activity and id=ref and id<>person and not excluded) then raise exception '활동의 다른 참여자를 선택해 주세요.'; end if;
      if (select count(*) from manitto_private.guesses where activity_id=p_activity and student_id=person)>=100 then raise exception '저장할 수 있는 추리 기록 수를 초과했습니다.'; end if;
      insert into manitto_private.guesses(activity_id,student_id,suspect_id,reason,created_at)
        values(p_activity,person,ref,coalesce(p_data->>'reason',''),now());
    else raise exception '지원하지 않는 명령입니다.';
  end case;
  perform manitto_private.bump(p_activity,'teacher');
  return 'true';
end $$;

revoke execute on all functions in schema manitto_private from public, anon, authenticated;
revoke execute on function public.manitto_can_sync(uuid,text), public.manitto_teacher_list(),
  public.manitto_teacher_import(jsonb), public.manitto_teacher_get(uuid), public.manitto_teacher_write(text,uuid,jsonb),
  public.manitto_student_login(uuid,integer,text), public.manitto_student_get(uuid),
  public.manitto_student_write(text,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.manitto_can_sync(uuid,text), public.manitto_teacher_list(),
  public.manitto_teacher_import(jsonb), public.manitto_teacher_get(uuid), public.manitto_teacher_write(text,uuid,jsonb),
  public.manitto_student_login(uuid,integer,text), public.manitto_student_get(uuid),
  public.manitto_student_write(text,uuid,jsonb) to authenticated;
commit;
