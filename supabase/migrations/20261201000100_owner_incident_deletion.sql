begin;

create table teambrief_private.incident_deletions (
  report_id uuid primary key,
  venue_id uuid not null,
  actor_id uuid not null,
  occurred_at timestamptz not null default clock_timestamp(),
  reason text not null check (reason ~ '[^[:space:]]' and char_length(reason) <= 10000)
);
create table teambrief_private.incident_deletion_files (
  report_id uuid not null references teambrief_private.incident_deletions(report_id),
  object_path text not null,
  primary key (report_id, object_path)
);

-- Only the deletion RPC writes this guard, and only for the lifetime of its
-- transaction. Neither client roles nor caller-controlled settings can set it.
create table teambrief_private.incident_deletion_guard (
  report_id uuid primary key,
  transaction_id xid8 not null
);
alter table teambrief_private.incident_deletions enable row level security;
alter table teambrief_private.incident_deletion_files enable row level security;
alter table teambrief_private.incident_deletion_guard enable row level security;
revoke all on teambrief_private.incident_deletions, teambrief_private.incident_deletion_files,
  teambrief_private.incident_deletion_guard from public, anon, authenticated, service_role;
create index incident_deletions_venue_idx on teambrief_private.incident_deletions(venue_id, occurred_at desc);

create function teambrief_private.guard_incident_removal() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_report uuid;
begin
  if tg_op = 'DELETE' then
    case tg_table_name
      when 'incident_reports' then v_report := old.id;
      when 'decision_history' then
        select d.report_id into v_report from public.decisions d where d.id = old.decision_id;
      else v_report := old.report_id;
    end case;
    if exists (
      select 1 from teambrief_private.incident_deletion_guard g
      where g.report_id = v_report and g.transaction_id = pg_current_xact_id_if_assigned()
    ) then return old; end if;
  end if;
  raise exception using errcode = '55000', message = 'This record is immutable';
end;
$$;

drop trigger reports_no_delete on public.incident_reports;
create trigger reports_no_delete before delete on public.incident_reports
  for each row execute function teambrief_private.guard_incident_removal();
drop trigger decisions_no_delete on public.decisions;
create trigger decisions_no_delete before delete on public.decisions
  for each row execute function teambrief_private.guard_incident_removal();
drop trigger history_immutable on public.decision_history;
create trigger history_immutable before update or delete on public.decision_history
  for each row execute function teambrief_private.guard_incident_removal();
drop trigger incident_report_changes_immutable on teambrief_private.incident_report_changes;
create trigger incident_report_changes_immutable before update or delete on teambrief_private.incident_report_changes
  for each row execute function teambrief_private.guard_incident_removal();

-- Prevent replay of cached report submissions and photo preparation after deletion.
-- Initial submissions and uploads already acquire this same advisory lock.
create function teambrief_private.reject_deleted_incident_id() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_report uuid;
begin
  if tg_table_name = 'incident_reports' then
    v_report := new.id;
    perform pg_advisory_xact_lock(hashtextextended(v_report::text, 0));
  else
    -- Initial photo preparation holds the advisory lock. Edit preparation
    -- holds the report row lock instead, so taking the advisory lock here
    -- would invert the deletion lock order.
    v_report := new.report_id;
  end if;
  if exists (select 1 from teambrief_private.incident_deletions a where a.report_id = v_report) then
    raise exception using errcode = '55000', message = 'This incident was permanently removed.';
  end if;
  return new;
end;
$$;
create trigger reports_reject_deleted_id before insert on public.incident_reports
  for each row execute function teambrief_private.reject_deleted_incident_id();
create trigger uploads_reject_deleted_id before insert on teambrief_private.incident_photo_uploads
  for each row execute function teambrief_private.reject_deleted_incident_id();

create function teambrief_private.incident_deletion_paths(p_venue uuid, p_report uuid)
returns table (object_path text) language sql stable set search_path = '' as $$
  select p.object_path from public.incident_photos p where p.venue_id = p_venue and p.report_id = p_report
  union
  select u.object_path from teambrief_private.incident_photo_uploads u
    where u.venue_id = p_venue and u.report_id = p_report
  union
  select c.retired_photo_path from teambrief_private.incident_report_changes c
    where c.report_id = p_report and c.retired_photo_path is not null;
$$;

create function teambrief_private.incident_deletion_status(p_report public.incident_reports, p_decision public.decisions)
returns text language sql immutable set search_path = '' as $$
  select case when p_report.withdrawn_at is not null then 'Withdrawn'
    when p_decision.kind = 'no-ban' then 'No ban'
    when p_decision.lifted_at is not null then 'Ban lifted'
    when p_decision.kind = 'ban' then 'Active ban'
    else 'Pending review' end;
$$;

create function teambrief_private.incident_deletion_summary(p_report public.incident_reports)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id', p_report.id, 'label', p_report.label, 'occurred_at', p_report.occurred_at,
    'revision', p_report.revision, 'status', teambrief_private.incident_deletion_status(p_report, d),
    'decisions', case when d.id is null then 0 else 1 end,
    'decision_history', (select count(*) from public.decision_history h where h.decision_id = d.id),
    'updates', (select count(*) from public.venue_updates u where u.decision_id = d.id),
    'reads', (select count(*) from public.venue_update_reads r join public.venue_updates u on u.id = r.update_id where u.decision_id = d.id),
    'report_history', (select count(*) from teambrief_private.incident_report_changes h where h.report_id = p_report.id),
    'photos', (select count(*) from teambrief_private.incident_deletion_paths(p_report.venue_id, p_report.id) p
      join storage.objects o on o.bucket_id = 'incident-photos' and o.name = p.object_path)
  )
  from (select 1) s left join public.decisions d on d.report_id = p_report.id;
$$;

create function public.search_teambrief_incident_deletions(p_venue uuid, p_query text, p_before uuid default null)
returns table (id uuid, label text, occurred_at timestamptz, status text)
language plpgsql security definer set search_path = '' as $$
begin
  perform teambrief_private.require_administrator(null);
  return query select r.id, r.label, r.occurred_at, teambrief_private.incident_deletion_status(r, d)
    from public.incident_reports r left join public.decisions d on d.report_id = r.id
    where r.venue_id = p_venue and (p_before is null or r.id < p_before)
      and (strpos(lower(r.label), lower(left(coalesce(p_query, ''), 100))) > 0
        or coalesce(p_query, '') = '' or r.id::text = p_query)
    order by r.id desc limit 25;
end;
$$;

create function public.preview_teambrief_incident_deletion(p_venue uuid, p_report uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_report public.incident_reports;
begin
  perform teambrief_private.require_administrator(null);
  select * into v_report from public.incident_reports r where r.venue_id = p_venue and r.id = p_report;
  if not found then raise exception using errcode = '55000', message = 'Incident unavailable. Search again.'; end if;
  return teambrief_private.incident_deletion_summary(v_report);
end;
$$;

create function public.delete_teambrief_incident(p_venue uuid, p_report uuid, p_label text, p_reason text, p_summary jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare v_report public.incident_reports;
begin
  perform 1 from teambrief_private.app_owners o where o.user_id = auth.uid() for share;
  if not found then raise exception using errcode = '42501', message = 'Owner access required.'; end if;
  if p_report is null or p_venue is null or p_reason is null or p_reason !~ '[^[:space:]]'
      or char_length(p_reason) > 10000 then
    raise exception using errcode = '23514', message = 'Enter a reason of up to 10000 characters.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_report::text, 0));
  if exists (select 1 from teambrief_private.incident_deletions a where a.report_id = p_report and a.venue_id = p_venue) then
    return;
  end if;
  select * into v_report from public.incident_reports r where r.venue_id = p_venue and r.id = p_report for update;
  if not found then raise exception using errcode = '55000', message = 'Incident unavailable. Search again.'; end if;
  -- Decision creation takes the report lock; lifts take the decision lock.
  perform 1 from public.decisions d where d.report_id = p_report for update;
  -- Drain any in-flight uploads and prevent new ones before capturing paths.
  perform 1 from teambrief_private.incident_photo_uploads u
    where u.venue_id = p_venue and u.report_id = p_report for update;
  -- Prevent a new read receipt between the preview comparison and cascade.
  perform 1 from public.venue_updates u join public.decisions d on d.id = u.decision_id
    where d.report_id = p_report for update of u;

  if p_label is distinct from v_report.label then
    raise exception using errcode = '23514', message = 'Type the person label exactly as shown.';
  end if;
  if p_summary is distinct from teambrief_private.incident_deletion_summary(v_report) then
    raise exception using errcode = '55000', message = 'This incident or its linked data changed. Review the current summary before deleting.';
  end if;

  insert into teambrief_private.incident_deletions(report_id, venue_id, actor_id, reason)
    values (p_report, p_venue, auth.uid(), btrim(p_reason));
  insert into teambrief_private.incident_deletion_guard values (p_report, pg_current_xact_id());
  insert into teambrief_private.incident_deletion_files(report_id, object_path)
    select p_report, p.object_path from teambrief_private.incident_deletion_paths(p_venue, p_report) p;

  delete from public.venue_updates u using public.decisions d where u.decision_id = d.id and d.report_id = p_report;
  delete from public.decision_history h using public.decisions d where h.decision_id = d.id and d.report_id = p_report;
  delete from public.decisions d where d.report_id = p_report;
  delete from teambrief_private.incident_report_changes c where c.report_id = p_report;
  delete from public.incident_photos p where p.report_id = p_report;
  delete from teambrief_private.incident_photo_uploads u where u.venue_id = p_venue and u.report_id = p_report;
  delete from public.incident_reports r where r.id = p_report;
  delete from teambrief_private.incident_deletion_guard g where g.report_id = p_report;
end;
$$;

create function public.pending_teambrief_incident_cleanup(p_venue uuid, p_report uuid default null)
returns table (report_id uuid, occurred_at timestamptz, pending boolean)
language plpgsql security definer set search_path = '' as $$
begin
  perform teambrief_private.require_administrator(null);
  return query select a.report_id, a.occurred_at, exists (
    select 1 from teambrief_private.incident_deletion_files f where f.report_id = a.report_id
  ) from teambrief_private.incident_deletions a
  where a.venue_id = p_venue and (
    (p_report is not null and a.report_id = p_report) or
    (p_report is null and exists (select 1 from teambrief_private.incident_deletion_files f where f.report_id = a.report_id))
  ) order by a.occurred_at desc, a.report_id limit 25;
end;
$$;

-- The Edge Function uses these RPCs after checking the caller through the
-- owner-only RPC. Paths and Storage privileges never cross into the browser.
create function public.teambrief_incident_cleanup_files(p_report uuid)
returns table (object_path text) language sql security definer set search_path = '' as $$
  select f.object_path from teambrief_private.incident_deletion_files f
  where f.report_id = p_report order by f.object_path limit 50;
$$;

create function public.finish_teambrief_incident_cleanup(p_report uuid, p_paths text[])
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  delete from teambrief_private.incident_deletion_files f
    where f.report_id = p_report and f.object_path = any(p_paths)
    and not exists (select 1 from storage.objects o where o.bucket_id = 'incident-photos' and o.name = f.object_path);
  return not exists (select 1 from teambrief_private.incident_deletion_files f where f.report_id = p_report);
end;
$$;

revoke all on function teambrief_private.guard_incident_removal(),
  teambrief_private.reject_deleted_incident_id(), teambrief_private.incident_deletion_paths(uuid, uuid),
  teambrief_private.incident_deletion_status(public.incident_reports, public.decisions),
  teambrief_private.incident_deletion_summary(public.incident_reports)
  from public, anon, authenticated, service_role;
revoke all on function public.search_teambrief_incident_deletions(uuid, text, uuid),
  public.preview_teambrief_incident_deletion(uuid, uuid),
  public.delete_teambrief_incident(uuid, uuid, text, text, jsonb),
  public.pending_teambrief_incident_cleanup(uuid, uuid),
  public.teambrief_incident_cleanup_files(uuid), public.finish_teambrief_incident_cleanup(uuid, text[])
  from public, anon, authenticated, service_role;
grant execute on function public.search_teambrief_incident_deletions(uuid, text, uuid),
  public.preview_teambrief_incident_deletion(uuid, uuid),
  public.delete_teambrief_incident(uuid, uuid, text, text, jsonb),
  public.pending_teambrief_incident_cleanup(uuid, uuid) to authenticated;
grant execute on function public.teambrief_incident_cleanup_files(uuid),
  public.finish_teambrief_incident_cleanup(uuid, text[]) to service_role;

commit;
