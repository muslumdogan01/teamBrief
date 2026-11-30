alter table public.incident_reports
  add column revision integer not null default 0 check (revision >= 0),
  add column updated_at timestamptz,
  add column withdrawn_at timestamptz,
  add column withdrawal_reason text,
  drop constraint incident_reports_check,
  add constraint incident_reports_time_check check (
    isfinite(occurred_at) and isfinite(created_at) and occurred_at <= coalesce(updated_at, created_at)
  ),
  add constraint incident_reports_withdrawal_check check (
    (withdrawn_at is null and withdrawal_reason is null)
    or (withdrawn_at is not null and withdrawal_reason is not null
        and withdrawal_reason ~ '[^[:space:]]' and char_length(withdrawal_reason) <= 10000)
  );

drop trigger reports_immutable on public.incident_reports;
create trigger reports_no_delete before delete on public.incident_reports
  for each row execute function teambrief_private.reject_change();

alter table teambrief_private.incident_photo_uploads add column edit_revision integer;

create table teambrief_private.incident_report_changes (
  report_id uuid not null references public.incident_reports(id) on delete restrict,
  operation_id uuid not null,
  revision integer not null,
  actor_id uuid not null references public.profiles(id) on delete restrict,
  occurred_at timestamptz not null,
  kind text not null check (kind in ('edited', 'withdrawn')),
  changed_fields text[] not null,
  request_hash bytea not null,
  retired_photo_path text,
  primary key (report_id, operation_id),
  unique (report_id, revision)
);
alter table teambrief_private.incident_report_changes enable row level security;
revoke all on teambrief_private.incident_report_changes from public, anon, authenticated;
create trigger incident_report_changes_immutable before update or delete on teambrief_private.incident_report_changes
  for each row execute function teambrief_private.reject_change();

create function teambrief_private.lock_owned_report(p_venue_id uuid, p_report_id uuid)
returns public.incident_reports language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := teambrief_private.require_member(p_venue_id);
  v_report public.incident_reports;
begin
  select r.* into v_report from public.incident_reports r
    where r.venue_id = p_venue_id and r.id = p_report_id and r.reported_by = v_user
    for update;
  if not found then
    raise exception using errcode = '42501', message = 'Report unavailable.';
  end if;
  return v_report;
end;
$$;

create function teambrief_private.require_open_revision(p_report public.incident_reports, p_revision integer)
returns void language plpgsql set search_path = '' as $$
begin
  if p_report.withdrawn_at is not null or exists (
    select 1 from public.decisions d where d.report_id = p_report.id
  ) then
    raise exception using errcode = '55000', message = 'This report has been reviewed or withdrawn. Return to My Incidents to see its status.';
  end if;
  if p_revision is distinct from p_report.revision then
    raise exception using errcode = '55000', message = 'This report changed. Cancel and reopen it before trying again.';
  end if;
end;
$$;

-- Serialize decisions and author changes on the same report row, including
-- inserts that go through the existing decision RPC.
create function teambrief_private.require_unwithdrawn_decision_report()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_withdrawn_at timestamptz;
begin
  select r.withdrawn_at into v_withdrawn_at from public.incident_reports r
    where r.id = new.report_id and r.venue_id = new.venue_id for update;
  if v_withdrawn_at is not null then
    raise exception using errcode = '55000', message = 'This report has been withdrawn.';
  end if;
  return new;
end;
$$;
create trigger decisions_report_open before insert on public.decisions
  for each row execute function teambrief_private.require_unwithdrawn_decision_report();

create function public.prepare_incident_edit_photo(p_venue_id uuid, p_report_id uuid, p_revision integer, p_upload_id uuid)
returns table (object_path text, uploaded boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_report public.incident_reports := teambrief_private.lock_owned_report(p_venue_id, p_report_id);
  v_upload teambrief_private.incident_photo_uploads;
begin
  perform teambrief_private.require_open_revision(v_report, p_revision);
  insert into teambrief_private.incident_photo_uploads
    (venue_id, report_id, user_id, upload_id, object_path, edit_revision)
    values (p_venue_id, p_report_id, v_report.reported_by, p_upload_id,
      p_venue_id::text || '/' || p_report_id::text || '/' || gen_random_uuid()::text, p_revision)
    on conflict (venue_id, report_id, user_id, upload_id) do nothing;
  select u.* into v_upload from teambrief_private.incident_photo_uploads u
    where u.venue_id = p_venue_id and u.report_id = p_report_id and u.user_id = v_report.reported_by
      and u.upload_id = p_upload_id;
  if v_upload.edit_revision is distinct from p_revision or v_upload.committed
      or v_upload.abandoned_at is not null or v_upload.expires_at <= statement_timestamp() then
    raise exception using errcode = '55000', message = 'The upload expired or was discarded. Select the photo again.';
  end if;
  return query select v_upload.object_path, exists (
    select 1 from storage.objects o where o.bucket_id = 'incident-photos'
      and o.name = v_upload.object_path and o.owner_id = v_report.reported_by::text
  );
end;
$$;

create function public.edit_incident_report(
  p_venue_id uuid, p_report_id uuid, p_revision integer, p_operation_id uuid,
  p_label text, p_occurred_at timestamptz, p_incident_type text, p_severity text,
  p_appearance text, p_description text, p_photo_action text, p_photo_path text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  v_report public.incident_reports := teambrief_private.lock_owned_report(p_venue_id, p_report_id);
  v_previous teambrief_private.incident_report_changes;
  v_hash bytea := pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_array(
    p_revision, p_label, extract(epoch from p_occurred_at), p_incident_type, p_severity,
    p_appearance, p_description, p_photo_action, p_photo_path)::text, 'UTF8'));
  v_now timestamptz := statement_timestamp();
  v_old_path text;
  v_retired_path text;
  v_fields text[];
begin
  if p_operation_id is null then
    raise exception using errcode = '23514', message = 'An operation ID is required.';
  end if;
  select c.* into v_previous from teambrief_private.incident_report_changes c
    where c.report_id = p_report_id and c.operation_id = p_operation_id;
  if found then
    if v_previous.kind <> 'edited' or v_previous.request_hash <> v_hash then
      raise exception using errcode = '55000', message = 'This operation was already used with different details.';
    end if;
    return v_previous.retired_photo_path;
  end if;

  perform teambrief_private.require_open_revision(v_report, p_revision);
  if p_photo_action is null or p_photo_action not in ('keep', 'remove', 'replace')
      or (p_photo_action = 'replace') <> (p_photo_path is not null) then
    raise exception using errcode = '23514', message = 'Choose a valid photo action.';
  end if;
  select p.object_path into v_old_path from public.incident_photos p where p.report_id = p_report_id;

  if p_photo_action = 'replace' then
    update teambrief_private.incident_photo_uploads u set committed = true
      where u.object_path = p_photo_path and u.venue_id = p_venue_id and u.report_id = p_report_id
        and u.user_id = v_report.reported_by and u.edit_revision = p_revision
        and not u.committed and u.abandoned_at is null and u.expires_at > statement_timestamp();
    if not found then
      raise exception using errcode = '42501', message = 'Photo upload unavailable. Select the photo again.';
    end if;
    if not exists (
      select 1 from storage.objects o where o.bucket_id = 'incident-photos' and o.name = p_photo_path
        and o.owner_id = v_report.reported_by::text
        and o.metadata ->> 'mimetype' in ('image/jpeg', 'image/png', 'image/webp')
        and (o.metadata ->> 'size')::bigint between 1 and 5000000
    ) then
      raise exception using errcode = '23514', message = 'Photo upload incomplete. Retry saving the report.';
    end if;
    insert into public.incident_photos (report_id, venue_id, object_path)
      values (p_report_id, p_venue_id, p_photo_path)
      on conflict (report_id) do update set object_path = excluded.object_path;
  elsif p_photo_action = 'remove' then
    delete from public.incident_photos where report_id = p_report_id;
  end if;

  if p_photo_action <> 'keep' then
    v_retired_path := v_old_path;
    -- The old path becomes deletable only when the entire edit commits.
    if v_retired_path is not null then
      insert into teambrief_private.incident_photo_uploads
        (venue_id, report_id, user_id, upload_id, object_path, abandoned_at)
        values (p_venue_id, p_report_id, v_report.reported_by, gen_random_uuid(), v_retired_path, v_now)
        on conflict (object_path) do update set committed = false, abandoned_at = excluded.abandoned_at;
    end if;
  end if;

  v_fields := array_remove(array[
    case when v_report.label is distinct from p_label then 'label' end,
    case when v_report.occurred_at is distinct from p_occurred_at then 'occurred_at' end,
    case when v_report.incident_type is distinct from p_incident_type then 'incident_type' end,
    case when v_report.severity is distinct from p_severity then 'severity' end,
    case when v_report.appearance is distinct from p_appearance then 'appearance' end,
    case when v_report.description is distinct from p_description then 'description' end,
    case when v_retired_path is not null or p_photo_action = 'replace' then 'photo' end
  ], null);

  if cardinality(v_fields) = 0 then return null; end if;
  update public.incident_reports
    set label = p_label, occurred_at = p_occurred_at, incident_type = p_incident_type,
      severity = p_severity, appearance = p_appearance, description = p_description,
      updated_at = v_now, revision = revision + 1
    where id = p_report_id;
  insert into teambrief_private.incident_report_changes
    values (p_report_id, p_operation_id, p_revision + 1, v_report.reported_by, v_now,
      'edited', v_fields, v_hash, v_retired_path);
  return v_retired_path;
end;
$$;

create function public.withdraw_incident_report(
  p_venue_id uuid, p_report_id uuid, p_revision integer, p_operation_id uuid, p_reason text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  v_report public.incident_reports := teambrief_private.lock_owned_report(p_venue_id, p_report_id);
  v_previous teambrief_private.incident_report_changes;
  v_hash bytea := pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_array(p_revision, p_reason)::text, 'UTF8'));
  v_now timestamptz := statement_timestamp();
begin
  if p_operation_id is null or p_reason is null or p_reason !~ '[^[:space:]]' or char_length(p_reason) > 10000 then
    raise exception using errcode = '23514', message = 'Enter a reason for withdrawing the report.';
  end if;
  select c.* into v_previous from teambrief_private.incident_report_changes c
    where c.report_id = p_report_id and c.operation_id = p_operation_id;
  if found then
    if v_previous.kind <> 'withdrawn' or v_previous.request_hash <> v_hash then
      raise exception using errcode = '55000', message = 'This operation was already used with different details.';
    end if;
    return;
  end if;
  perform teambrief_private.require_open_revision(v_report, p_revision);
  update public.incident_reports
    set withdrawn_at = v_now, withdrawal_reason = p_reason, revision = revision + 1
    where id = p_report_id;
  insert into teambrief_private.incident_report_changes
    values (p_report_id, p_operation_id, p_revision + 1, v_report.reported_by, v_now,
      'withdrawn', array['withdrawn_at', 'withdrawal_reason'], v_hash, null);
end;
$$;

create or replace function public.get_teambrief_totals(p_venue_id uuid)
returns table(active_bans bigint, my_incidents bigint, awaiting_review bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not teambrief_private.is_member(p_venue_id) then
    raise exception using errcode = '42501', message = 'Venue access denied';
  end if;
  return query select
    (select count(*) from public.decisions d where d.venue_id = p_venue_id and d.kind = 'ban' and d.lifted_at is null),
    (select count(*) from public.incident_reports r where r.venue_id = p_venue_id and r.reported_by = (select auth.uid())),
    case when teambrief_private.is_manager(p_venue_id) then (
      select count(*) from public.incident_reports r where r.venue_id = p_venue_id and r.withdrawn_at is null
        and not exists (select 1 from public.decisions d where d.report_id = r.id)
    ) end;
end;
$$;

revoke all on function teambrief_private.lock_owned_report(uuid, uuid),
  teambrief_private.require_open_revision(public.incident_reports, integer),
  teambrief_private.require_unwithdrawn_decision_report(),
  public.prepare_incident_edit_photo(uuid, uuid, integer, uuid),
  public.edit_incident_report(uuid, uuid, integer, uuid, text, timestamptz, text, text, text, text, text, text),
  public.withdraw_incident_report(uuid, uuid, integer, uuid, text) from public, anon, authenticated;

grant execute on function public.prepare_incident_edit_photo(uuid, uuid, integer, uuid),
  public.edit_incident_report(uuid, uuid, integer, uuid, text, timestamptz, text, text, text, text, text, text),
  public.withdraw_incident_report(uuid, uuid, integer, uuid, text) to authenticated;
