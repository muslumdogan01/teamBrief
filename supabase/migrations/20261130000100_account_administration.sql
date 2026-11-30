begin;

create table teambrief_private.app_owners (
  user_id uuid primary key references auth.users(id) on delete restrict
);
create table teambrief_private.venue_invites (
  id uuid primary key default gen_random_uuid(),
  venue_id uuid not null references public.venues(id),
  email text not null,
  role text not null check (role in ('staff', 'manager')),
  token uuid not null unique default gen_random_uuid(),
  expires_at timestamptz not null,
  sent_at timestamptz not null,
  revoked_at timestamptz,
  accepted_at timestamptz,
  accepted_by uuid references auth.users(id)
);
create unique index venue_invites_pending on teambrief_private.venue_invites(venue_id, email)
  where revoked_at is null and accepted_at is null;

create table teambrief_private.administration_audit (
  id bigint generated always as identity primary key,
  actor_id uuid not null references auth.users(id),
  venue_id uuid references public.venues(id),
  action text not null,
  details jsonb not null,
  occurred_at timestamptz not null default clock_timestamp()
);
create index administration_audit_actor on teambrief_private.administration_audit(actor_id, occurred_at);
alter table teambrief_private.app_owners enable row level security;
alter table teambrief_private.venue_invites enable row level security;
alter table teambrief_private.administration_audit enable row level security;
revoke all on teambrief_private.app_owners, teambrief_private.venue_invites, teambrief_private.administration_audit
  from public, anon, authenticated;

create function public.is_teambrief_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from teambrief_private.app_owners where user_id = auth.uid());
$$;

create function teambrief_private.require_administrator(p_venue uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if public.is_teambrief_owner() then return true; end if;
  if p_venue is null then raise exception using errcode = '42501', message = 'Owner access required.'; end if;
  perform teambrief_private.require_member(p_venue, true);
  return false;
end;
$$;

create function teambrief_private.bootstrap_owner(p_user uuid) returns void
language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(48310952);
  if exists (select 1 from teambrief_private.app_owners where user_id = p_user) then return; end if;
  if exists (select 1 from teambrief_private.app_owners) then
    raise exception 'An Owner has already been configured.';
  end if;
  if not exists (select 1 from auth.users where id = p_user and email_confirmed_at is not null) then
    raise exception 'Supply an existing, verified Auth user ID.';
  end if;
  insert into teambrief_private.app_owners values (p_user);
  insert into teambrief_private.administration_audit(actor_id, action, details)
    values (p_user, 'owner_bootstrapped', jsonb_build_object('user_id', p_user, 'source', 'database_operator'));
end;
$$;

create function public.teambrief_administration(p_venue uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner boolean := teambrief_private.require_administrator(p_venue);
begin
  return jsonb_build_object(
    'venues', coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name) order by name,id)
      from public.venues where v_owner or id = p_venue), '[]'),
    'members', coalesce((select jsonb_agg(jsonb_build_object('id',m.user_id,'email',u.email,
      'name',p.display_name,'role',m.role,'active',m.is_active,'owner',o.user_id is not null) order by p.display_name,m.user_id)
      from public.venue_memberships m join public.profiles p on p.id=m.user_id join auth.users u on u.id=m.user_id
      left join teambrief_private.app_owners o on o.user_id=m.user_id where m.venue_id=p_venue), '[]'),
    'invites', coalesce((select jsonb_agg(jsonb_build_object('id',id,'email',email,'role',role,'expires',expires_at)
      order by sent_at desc) from teambrief_private.venue_invites where venue_id=p_venue
      and accepted_at is null and revoked_at is null and (v_owner or role='staff')), '[]'),
    'audit', coalesce((select jsonb_agg(to_jsonb(a) order by a.id desc) from (
      select a.id,a.action,a.details,a.occurred_at,a.actor_id,u.email as actor_email
      from teambrief_private.administration_audit a join auth.users u on u.id=a.actor_id
      where v_owner and a.venue_id=p_venue order by a.id desc limit 100
    ) a), '[]')
  );
end;
$$;

create function public.create_teambrief_venue(p_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform teambrief_private.require_administrator(null);
  insert into public.venues(name) values (btrim(p_name)) returning id into v_id;
  insert into teambrief_private.administration_audit(actor_id,venue_id,action,details)
    values (auth.uid(), v_id, 'pub_created', jsonb_build_object('name',btrim(p_name)));
  return v_id;
end;
$$;

create function public.set_teambrief_membership(p_venue uuid,p_user uuid,p_role text,p_active boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_owner boolean; v_previous public.venue_memberships; v_email text;
begin
  perform pg_advisory_xact_lock(48310952);
  v_owner := teambrief_private.require_administrator(p_venue);
  if p_venue is null or p_role is null or p_role not in ('staff','manager') or p_active is null then
    raise exception 'Invalid membership change.';
  end if;
  select * into v_previous from public.venue_memberships where venue_id=p_venue and user_id=p_user for update;
  if not found then raise exception 'Membership not found.'; end if;
  if not v_owner and (v_previous.role <> 'staff' or p_role <> 'staff' or p_active or exists
    (select 1 from teambrief_private.app_owners where user_id=p_user)) then
    raise exception using errcode='42501', message='Managers can only disable Staff access at their pub.';
  end if;
  if not p_active or v_previous.role <> p_role then
    select lower(email) into v_email from auth.users where id=p_user;
    with revoked as (
      update teambrief_private.venue_invites set revoked_at=clock_timestamp()
      where venue_id=p_venue and email=v_email and revoked_at is null and accepted_at is null
        and (v_owner or role='staff') returning id
    )
    insert into teambrief_private.administration_audit(actor_id,venue_id,action,details)
      select auth.uid(),p_venue,'invite_cancelled',jsonb_build_object('invite_id',id,'email',v_email) from revoked;
  end if;
  if v_previous.role=p_role and v_previous.is_active=p_active then return; end if;
  update public.venue_memberships set role=p_role,is_active=p_active where venue_id=p_venue and user_id=p_user;
  insert into teambrief_private.administration_audit(actor_id,venue_id,action,details)
    values (auth.uid(),p_venue,'membership_changed',jsonb_build_object('user_id',p_user,
      'previous_role',v_previous.role,'previous_active',v_previous.is_active,'role',p_role,'active',p_active));
end;
$$;

create function public.teambrief_invite_action(p_venue uuid,p_action text,p_email text default null,
  p_role text default null,p_invite uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_owner boolean; v_invite teambrief_private.venue_invites; v_target auth.users;
  v_now timestamptz := clock_timestamp(); v_email text; v_role text;
begin
  perform pg_advisory_xact_lock(48310952);
  v_owner := teambrief_private.require_administrator(p_venue);
  if p_venue is null or p_action is null or p_action not in ('send','resend','cancel') then raise exception 'Invalid invitation action.'; end if;
  if p_action='send' then
    v_email := lower(btrim(p_email)); v_role := p_role;
    if v_email is null or length(v_email)>254 or v_email !~ '^[^[:space:]<>@]+@[^[:space:]<>@]+\.[^[:space:]<>@]+$' then
      raise exception 'Enter a valid email address.';
    end if;
    if v_role is null or v_role not in ('staff','manager') then raise exception 'Choose a membership role.'; end if;
    if not v_owner and v_role <> 'staff' then raise exception using errcode='42501', message='Only Owners can invite Managers.'; end if;
    if exists (select 1 from teambrief_private.venue_invites where venue_id=p_venue and email=v_email
      and accepted_at is null and revoked_at is null) then raise exception 'An invitation already exists. Use Resend or Cancel.'; end if;
  else
    select * into v_invite from teambrief_private.venue_invites where id=p_invite and venue_id=p_venue
      and revoked_at is null and accepted_at is null;
    if not found then raise exception 'Invitation is no longer pending.'; end if;
    v_email := v_invite.email; v_role := v_invite.role;
  end if;
  if not v_owner and v_role <> 'staff' then raise exception using errcode='42501', message='Only Owners can manage Manager invitations.'; end if;
  if p_action='cancel' then
    update teambrief_private.venue_invites set revoked_at=v_now where id=v_invite.id;
  else
    select * into v_target from auth.users where lower(email)=v_email and is_sso_user is false;
    if not v_owner and exists (select 1 from teambrief_private.app_owners where user_id=v_target.id) then
      raise exception using errcode='42501', message='Only Owners can manage this account.';
    end if;
    if exists (select 1 from public.venue_memberships where venue_id=p_venue and user_id=v_target.id
      ) then raise exception 'Access already exists. Ask the Owner to manage this membership.'; end if;
    if (select count(*) from teambrief_private.administration_audit where actor_id=auth.uid()
        and occurred_at > v_now - interval '1 hour' and action in ('invite_sent','invite_resent')) >= 20
      or exists (select 1 from teambrief_private.venue_invites where venue_id=p_venue and email=v_email
        and sent_at > v_now - interval '1 minute') then
      raise exception 'Invitation limit reached. Try again later.';
    end if;
    if p_action='send' then
      insert into teambrief_private.venue_invites(venue_id,email,role,sent_at,expires_at)
        values (p_venue,v_email,v_role,v_now,v_now+interval '48 hours') returning * into v_invite;
    else
      update teambrief_private.venue_invites set token=gen_random_uuid(),sent_at=v_now,expires_at=v_now+interval '48 hours'
        where id=v_invite.id returning * into v_invite;
    end if;
  end if;
  insert into teambrief_private.administration_audit(actor_id,venue_id,action,details)
    values (auth.uid(),p_venue,case p_action when 'send' then 'invite_sent' when 'resend' then 'invite_resent' else 'invite_cancelled' end,
      jsonb_build_object('invite_id',v_invite.id,'email',v_email,'role',v_role));
  if p_action='cancel' then return jsonb_build_object('id',v_invite.id); end if;
  return jsonb_build_object('id',v_invite.id,'email',v_email,'token',v_invite.token,
    'setup',coalesce(nullif(v_target.encrypted_password,'') is null,true),'new_user',v_target.id is null);
end;
$$;

create function public.teambrief_invite_available(p_token uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from teambrief_private.venue_invites
    where token=p_token and revoked_at is null and accepted_at is null and expires_at > statement_timestamp());
$$;
revoke execute on function public.teambrief_invite_available(uuid) from public, anon, authenticated;
grant execute on function public.teambrief_invite_available(uuid) to anon, authenticated;

create function public.accept_teambrief_invite(p_token uuid,p_name text default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_invite teambrief_private.venue_invites; v_user auth.users;
begin
  perform pg_advisory_xact_lock(48310952);
  select * into v_invite from teambrief_private.venue_invites where token=p_token;
  select * into v_user from auth.users where id=auth.uid() and email_confirmed_at is not null;
  if v_invite.id is null or v_user.id is null or lower(v_user.email) is distinct from v_invite.email
    or v_invite.revoked_at is not null then
    raise exception using errcode='42501', message='Invitation unavailable for this account.';
  end if;
  if v_invite.accepted_by=v_user.id and exists (select 1 from public.venue_memberships
      where venue_id=v_invite.venue_id and user_id=v_user.id and is_active) then return v_invite.venue_id; end if;
  if v_invite.accepted_at is not null or v_invite.expires_at <= clock_timestamp() then
    raise exception 'This invitation has expired or already been used.';
  end if;
  if nullif(v_user.encrypted_password,'') is null then raise exception 'Set a password before accepting the invitation.'; end if;
  if exists (select 1 from public.venue_memberships where venue_id=v_invite.venue_id and user_id=v_user.id) then
    raise exception 'A membership already exists. Ask the Owner to manage access.';
  end if;
  if p_name is not null then update public.profiles set display_name=btrim(p_name) where id=v_user.id; end if;
  insert into public.venue_memberships(venue_id,user_id,role) values (v_invite.venue_id,v_user.id,v_invite.role);
  update teambrief_private.venue_invites set accepted_at=clock_timestamp(),accepted_by=v_user.id where id=v_invite.id;
  insert into teambrief_private.administration_audit(actor_id,venue_id,action,details)
    values (v_user.id,v_invite.venue_id,'invite_accepted',jsonb_build_object('invite_id',v_invite.id,'role',v_invite.role));
  return v_invite.venue_id;
end;
$$;

revoke execute on function teambrief_private.require_administrator(uuid),teambrief_private.bootstrap_owner(uuid)
  from public, anon, authenticated;
revoke execute on function public.is_teambrief_owner(),public.teambrief_administration(uuid),public.create_teambrief_venue(text),
  public.set_teambrief_membership(uuid,uuid,text,boolean),public.teambrief_invite_action(uuid,text,text,text,uuid),
  public.accept_teambrief_invite(uuid,text) from public, anon, authenticated;
grant execute on function public.is_teambrief_owner(),public.teambrief_administration(uuid),public.create_teambrief_venue(text),
  public.set_teambrief_membership(uuid,uuid,text,boolean),public.teambrief_invite_action(uuid,text,text,text,uuid),
  public.accept_teambrief_invite(uuid,text) to authenticated;

commit;
