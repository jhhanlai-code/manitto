begin;

alter table manitto_private.students add column card_pin bytea;

create table manitto_private.card_keys (
  singleton boolean primary key default true check (singleton),
  secret text not null
);
insert into manitto_private.card_keys(secret) values (encode(extensions.gen_random_bytes(32),'hex'));
alter table manitto_private.card_keys enable row level security;
revoke all on manitto_private.card_keys from public, anon, authenticated;

-- Issuing a replacement with an older client must invalidate its saved print code too.
create function manitto_private.clear_card_pin() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.card_pin is not distinct from old.card_pin then new.card_pin:=null; end if;
  return new;
end $$;
revoke execute on function manitto_private.clear_card_pin() from public, anon, authenticated;
create trigger manitto_clear_card_pin before update of pin_version on manitto_private.students
for each row execute function manitto_private.clear_card_pin();

create function public.manitto_teacher_overview(p_activity uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  snapshot jsonb:=public.manitto_teacher_get(p_activity);
  list jsonb;
begin
  select coalesce(jsonb_agg(row.value||jsonb_build_object('printable_pin',s.card_pin is not null) order by row.ordinality),'[]')
  into list
  from jsonb_array_elements(snapshot->'students') with ordinality as row
  join manitto_private.students s on s.activity_id=p_activity and s.id=(row.value->>'id')::uuid;
  return jsonb_set(snapshot,'{students}',list);
end $$;

create function public.manitto_teacher_issue_card_pins(p_activity uuid,p_picks jsonb) returns integer
language plpgsql security definer set search_path='' as $$
declare
  owner uuid:=manitto_private.teacher();
  pick jsonb;
  person uuid;
  student_no integer;
  code text;
  vault_key text;
  issued integer:=0;
begin
  perform 1 from manitto_private.activities where id=p_activity and owner_id=owner for update;
  if not found then raise exception '활동에 접근할 권한이 없습니다.' using errcode='42501'; end if;
  if jsonb_typeof(p_picks) is distinct from 'array' or jsonb_array_length(p_picks) not between 1 and 100
     or octet_length(p_picks::text)>12000 then raise exception '발급할 학생을 선택해 주세요.'; end if;
  select secret into strict vault_key from manitto_private.card_keys;
  for pick in select value from jsonb_array_elements(p_picks) loop
    person:=(pick->>'id')::uuid;
    code:=manitto_private.new_pin();
    update manitto_private.students
    set pin_hash=extensions.crypt(code,extensions.gen_salt('bf',8)), pin_version=pin_version+1,
        card_pin=extensions.pgp_sym_encrypt(code,vault_key,'cipher-algo=aes256')
    where activity_id=p_activity and id=person and not excluded and pin_version=(pick->>'version')::integer
    returning no into student_no;
    if not found then raise exception '선택한 학생 또는 PIN 발급 상태가 바뀌었습니다. 활동을 새로 고친 뒤 다시 시도해 주세요.'; end if;
    delete from manitto_private.sessions where activity_id=p_activity and student_id=person;
    delete from manitto_private.login_limits where activity_id=p_activity and key='n:'||student_no;
    issued:=issued+1;
  end loop;
  perform manitto_private.bump(p_activity,'student');
  perform manitto_private.bump(p_activity,'teacher');
  return issued;
end $$;

create function public.manitto_teacher_print_card_pins(p_activity uuid,p_students uuid[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  owner uuid:=manitto_private.teacher();
  vault_key text;
begin
  perform 1 from manitto_private.activities where id=p_activity and owner_id=owner;
  if not found then raise exception '활동에 접근할 권한이 없습니다.' using errcode='42501'; end if;
  if p_students is null or cardinality(p_students) not between 1 and 100 then raise exception '인쇄할 학생을 선택해 주세요.'; end if;
  select secret into strict vault_key from manitto_private.card_keys;
  return coalesce((select jsonb_agg(jsonb_build_object('id',id,'pin',extensions.pgp_sym_decrypt(card_pin,vault_key)))
    from manitto_private.students
    where activity_id=p_activity and id=any(p_students) and card_pin is not null and not excluded),'[]');
end $$;

revoke execute on function public.manitto_teacher_overview(uuid),
  public.manitto_teacher_issue_card_pins(uuid,jsonb), public.manitto_teacher_print_card_pins(uuid,uuid[])
  from public, anon, authenticated;
grant execute on function public.manitto_teacher_overview(uuid),
  public.manitto_teacher_issue_card_pins(uuid,jsonb), public.manitto_teacher_print_card_pins(uuid,uuid[]) to authenticated;

commit;
