-- Run as a database administrator after applying the group deletion migration.
-- Only synthetic groups are modified. The entire test is rolled back.
begin;
do $$
declare
  owner_id uuid;
  member_id uuid;
  group_id uuid := gen_random_uuid();
  other_group_id uuid := gen_random_uuid();
  pact_id uuid := gen_random_uuid();
  deleted_count integer;
begin
  select id into owner_id from public.profiles order by id limit 1;
  select id into member_id from public.profiles where id <> owner_id order by id limit 1;
  if owner_id is null or member_id is null then
    raise exception 'This smoke test requires two existing profiles';
  end if;

  insert into public.orgs (id, name, invite_code, created_by) values
    (group_id, 'Group deletion transaction test', group_id::text, owner_id),
    (other_group_id, 'Unrelated transaction test', other_group_id::text, member_id);
  insert into public.org_members (org_id, user_id, active) values
    (group_id, owner_id, true), (group_id, member_id, true);
  insert into public.challenges (id, org_id, name)
    values (pact_id, group_id, 'Temporary pact');
  insert into public.pact_members (challenge_id, user_id)
    values (pact_id, member_id);
  insert into public.check_ins (challenge_id, user_id, check_date, completed)
    values (pact_id, member_id, current_date, true);

  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  set local role anon;
  with removed as (delete from public.orgs where id = group_id returning id)
    select count(*) into deleted_count from removed;
  reset role;
  if deleted_count <> 0 then raise exception 'Anonymous deletion was allowed'; end if;

  perform set_config('request.jwt.claim.sub', member_id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', member_id, 'role', 'authenticated')::text, true);
  set local role authenticated;
  with removed as (delete from public.orgs where id = group_id returning id)
    select count(*) into deleted_count from removed;
  reset role;
  if deleted_count <> 0 then raise exception 'Member deletion was allowed'; end if;
  if not exists (select 1 from public.check_ins where challenge_id = pact_id) then
    raise exception 'Denied deletion modified the group';
  end if;

  perform set_config('request.jwt.claim.sub', owner_id::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  set local role authenticated;
  with removed as (delete from public.orgs where id = group_id returning id)
    select count(*) into deleted_count from removed;
  reset role;
  if deleted_count <> 1 then raise exception 'Creator deletion failed'; end if;
  if exists (select 1 from public.orgs where id = group_id)
    or exists (select 1 from public.org_members where org_id = group_id)
    or exists (select 1 from public.challenges where org_id = group_id)
    or exists (select 1 from public.pact_members where challenge_id = pact_id)
    or exists (select 1 from public.check_ins where challenge_id = pact_id) then
    raise exception 'Group deletion did not cascade to all dependent records';
  end if;
  if not exists (select 1 from public.orgs where id = other_group_id) then
    raise exception 'Unrelated group was modified';
  end if;
end $$;
rollback;
select 'PASS: anonymous and member blocked, creator allowed, dependencies removed, unrelated group preserved; all fixtures rolled back' as result;
