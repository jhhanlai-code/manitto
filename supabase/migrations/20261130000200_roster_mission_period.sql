begin;
alter table manitto_private.missions add column ends_on date,
  add constraint manitto_mission_period check (ends_on is null or (due_on is not null and ends_on>=due_on));

create function manitto_private.copy_mission_ends(p_activity uuid,p_missions jsonb) returns void
language sql set search_path='' as $$
  update manitto_private.missions m set ends_on=nullif(input.value->>'endDate','')::date
  from jsonb_array_elements(coalesce(p_missions,'[]')) with ordinality input
  where m.activity_id=p_activity and m.position=input.ordinality and nullif(input.value->>'endDate','') is not null
$$;
revoke execute on function manitto_private.copy_mission_ends(uuid,jsonb) from public, anon, authenticated;

alter function public.manitto_teacher_import(jsonb) set schema manitto_private;
revoke execute on function manitto_private.manitto_teacher_import(jsonb) from public, anon, authenticated;
create function public.manitto_teacher_import(p_activities jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare owner uuid:=manitto_private.teacher(); result jsonb; existing uuid[]; item jsonb; legacy uuid; imported uuid;
begin
  perform 1 from manitto_private.teachers where user_id=owner for no key update;
  select coalesce(array_agg(legacy_id),'{}') into existing from manitto_private.activities where owner_id=owner and legacy_id is not null;
  result:=manitto_private.manitto_teacher_import(p_activities);
  for item in select value from jsonb_array_elements(p_activities) loop
    legacy:=(item->>'id')::uuid;
    if legacy=any(existing) then continue; end if;
    select id into imported from manitto_private.activities where owner_id=owner and legacy_id=legacy;
    perform manitto_private.copy_mission_ends(imported,item->'missions');
    existing:=array_append(existing,legacy);
  end loop;
  return result;
end $$;
revoke execute on function public.manitto_teacher_import(jsonb) from public, anon, authenticated;
grant execute on function public.manitto_teacher_import(jsonb) to authenticated;

create function public.manitto_teacher_roster(
  p_activity uuid,p_mode text,p_students jsonb,p_expected uuid[]
) returns integer language plpgsql security definer set search_path='' as $$
declare owner uuid:=manitto_private.teacher(); a manitto_private.activities;
  existing uuid[]; size integer;
begin
  select * into a from manitto_private.activities where id=p_activity and owner_id=owner for update;
  if not found then raise exception '활동을 수정할 권한이 없습니다.' using errcode='42501'; end if;
  if p_mode is null or p_mode not in ('append','replace') or jsonb_typeof(p_students) is distinct from 'array'
      or octet_length(p_students::text)>50000 then raise exception '명단 형식을 확인해 주세요.'; end if;
  select coalesce(array_agg(id order by no),'{}') into existing from manitto_private.students where activity_id=p_activity;
  if existing is distinct from p_expected then raise exception '명단이 변경되었습니다. 다시 불러온 뒤 시도해 주세요.'; end if;
  size:=jsonb_array_length(p_students);
  if p_mode='append' then size:=size+cardinality(existing); end if;
  if size>100 then raise exception '최대 100명까지 등록할 수 있습니다.'; end if;
  if p_mode='append' and jsonb_array_length(p_students)=0 then return size; end if;
  if p_mode='replace' then
    delete from manitto_private.students where activity_id=p_activity;
    update manitto_private.activities set config=jsonb_set(config,'{rules}',
      coalesce(config->'rules','{}')||'{"blocked":[],"fixed":[]}'::jsonb) where id=p_activity;
  elsif a.drawn then
    update manitto_private.students set target_id=null,confirmed_at=null where activity_id=p_activity;
    delete from manitto_private.guesses where activity_id=p_activity;
    delete from manitto_private.sessions where activity_id=p_activity;
  end if;
  delete from manitto_private.login_limits where activity_id=p_activity;
  update manitto_private.activities set drawn=false,revealed=false where id=p_activity;
  insert into manitto_private.students(activity_id,id,no,name,gender,excluded)
  select p_activity,(s->>'id')::uuid,(s->>'no')::integer,btrim(s->>'name'),
    coalesce(s->>'gender',''),coalesce((s->>'exclude')::boolean,false)
  from jsonb_array_elements(p_students) s;
  perform manitto_private.bump(p_activity,'student');
  perform manitto_private.bump(p_activity,'teacher');
  return size;
end $$;

alter function public.manitto_teacher_write(text,uuid,jsonb) set schema manitto_private;
revoke execute on function manitto_private.manitto_teacher_write(text,uuid,jsonb) from public, anon, authenticated;

create function public.manitto_teacher_write(p_action text,p_activity uuid,p_data jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare owner uuid:=manitto_private.teacher(); result jsonb; mission uuid;
  begins date; finishes date; old_start date; old_end date; today date:=manitto_private.today();
begin
  if p_action='create' then
    result:=manitto_private.manitto_teacher_write(p_action,p_activity,p_data);
    perform manitto_private.copy_mission_ends((result#>>'{}')::uuid,p_data->'missions');
    return result;
  end if;
  if p_action is distinct from 'mission' then return manitto_private.manitto_teacher_write(p_action,p_activity,p_data); end if;
  perform 1 from manitto_private.activities where id=p_activity and owner_id=owner for update;
  if not found then raise exception '활동을 수정할 권한이 없습니다.' using errcode='42501'; end if;
  mission:=(p_data->>'id')::uuid;
  if mission is not null then
    select due_on,ends_on into old_start,old_end from manitto_private.missions where activity_id=p_activity and id=mission;
    if not found then raise exception '활동의 미션을 찾을 수 없습니다.'; end if;
  end if;
  begins:=nullif(p_data->>'date','')::date;
  if not (p_data ? 'endDate') then
    if begins is null and mission is null then begins:=today; end if;
    if begins is not distinct from old_start then finishes:=old_end; end if;
  else
    finishes:=nullif(p_data->>'endDate','')::date;
  end if;
  if mission is null or begins is distinct from old_start or finishes is distinct from old_end then
    if begins is null or begins<today then raise exception '미션 시작일은 오늘 이후로 선택해 주세요.'; end if;
    if finishes<begins then raise exception '미션 종료일은 시작일과 같거나 이후여야 합니다.'; end if;
  end if;
  if mission is null then
    result:=manitto_private.manitto_teacher_write('mission',p_activity,p_data||jsonb_build_object('date',begins));
    if finishes is not null then
      update manitto_private.missions set ends_on=finishes where id=(
        select id from manitto_private.missions where activity_id=p_activity order by position desc limit 1);
    end if;
  else
    -- Change the range together to preserve the period check when moving a mission.
    update manitto_private.missions set due_on=begins,ends_on=finishes,
      title=btrim(p_data->>'title'),content=coalesce(p_data->>'content','') where activity_id=p_activity and id=mission;
    perform manitto_private.bump(p_activity,'student');
    perform manitto_private.bump(p_activity,'teacher');
    result:='true';
  end if;
  with ranked as (
    select id,row_number() over(order by due_on nulls last,position,id)::integer as position
    from manitto_private.missions where activity_id=p_activity
  )
  update manitto_private.missions m set position=r.position from ranked r where m.id=r.id and m.position<>r.position;
  return result;
end $$;

create function manitto_private.check_mission_period() returns trigger
language plpgsql set search_path='' as $$
declare today date:=manitto_private.today();
begin
  if exists(select 1 from manitto_private.missions where activity_id=new.activity_id and id=new.mission_id
    and (due_on>today or coalesce(ends_on,due_on)<today)) then
    raise exception '미션 수행 기간에만 기록을 저장할 수 있습니다.';
  end if;
  return new;
end $$;
revoke execute on function manitto_private.check_mission_period() from public, anon, authenticated;
create trigger manitto_check_mission_period before insert on manitto_private.progress
for each row execute function manitto_private.check_mission_period();

revoke execute on function public.manitto_teacher_write(text,uuid,jsonb),
  public.manitto_teacher_roster(uuid,text,jsonb,uuid[]) from public, anon, authenticated;
grant execute on function public.manitto_teacher_write(text,uuid,jsonb),
  public.manitto_teacher_roster(uuid,text,jsonb,uuid[]) to authenticated;
commit;
