-- Run against local Supabase as postgres. All fixtures roll back.
\set ON_ERROR_STOP on
begin;

insert into auth.users(id) values
 ('31000000-0000-0000-0000-000000000001'),
 ('31000000-0000-0000-0000-000000000002');
insert into public.venues(id, name) values
 ('32000000-0000-0000-0000-000000000001', 'Report change test pub A'),
 ('32000000-0000-0000-0000-000000000002', 'Report change test pub B');
insert into public.venue_memberships(venue_id, user_id, role) values
 ('32000000-0000-0000-0000-000000000001', '31000000-0000-0000-0000-000000000001', 'staff'),
 ('32000000-0000-0000-0000-000000000002', '31000000-0000-0000-0000-000000000002', 'manager');

create function pg_temp.assert_change_denied(venue uuid, report uuid) returns void
language plpgsql as $$
begin
  begin
    perform public.edit_incident_report(venue, report, 0, gen_random_uuid(),
      'Edited', now() - interval '1 day', 'other', 'low', 'Test hat', 'Test description', 'keep', null);
    raise exception 'Edit unexpectedly succeeded';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.withdraw_incident_report(venue, report, 0, gen_random_uuid(), 'Test reason');
    raise exception 'Withdrawal unexpectedly succeeded';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.prepare_incident_edit_photo(venue, report, 0, gen_random_uuid());
    raise exception 'Replacement preparation unexpectedly succeeded';
  exception when insufficient_privilege then null;
  end;
end;
$$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '31000000-0000-0000-0000-000000000001', true);
select public.create_incident_report('32000000-0000-0000-0000-000000000001',
  'Test report', now() - interval '1 day', 'other', 'low', 'Test hat', 'Test description') as report \gset

-- Wrong venue with the original report ID, even though the caller owns it.
select pg_temp.assert_change_denied('32000000-0000-0000-0000-000000000002', :'report');

select set_config('request.jwt.claim.sub', '31000000-0000-0000-0000-000000000002', true);
select pg_temp.assert_change_denied('32000000-0000-0000-0000-000000000001', :'report');
select pg_temp.assert_change_denied('32000000-0000-0000-0000-000000000002', :'report');

reset role;
update public.venue_memberships set is_active = false
  where user_id = '31000000-0000-0000-0000-000000000001';
set local role authenticated;
select set_config('request.jwt.claim.sub', '31000000-0000-0000-0000-000000000001', true);
select pg_temp.assert_change_denied('32000000-0000-0000-0000-000000000001', :'report');

set local role anon;
select set_config('request.jwt.claim.sub', '', true);
select pg_temp.assert_change_denied('32000000-0000-0000-0000-000000000001', :'report');
rollback;
\echo Report change access checks passed; fixtures rolled back.
