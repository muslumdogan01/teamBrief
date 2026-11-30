begin;

-- GoTrue generates a temporary password during invite verification.
-- Track application password setup independently of that implementation detail.
create table teambrief_private.invited_account_setup (
  email text primary key,
  completed_at timestamptz
);
alter table teambrief_private.invited_account_setup enable row level security;
revoke all on teambrief_private.invited_account_setup from public, anon, authenticated;

create function teambrief_private.invited_account_needs_password(p_email text,p_hash text) returns boolean
language sql stable set search_path = '' as $$
  select nullif(p_hash,'') is null or exists (
    select 1 from teambrief_private.invited_account_setup
    where email=p_email and completed_at is null
  );
$$;

create function public.complete_teambrief_invite_password(p_token uuid,p_user uuid,p_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_name is null or p_name !~ '[^[:space:]]' or char_length(btrim(p_name)) > 100 then
    raise exception 'Enter a valid name.';
  end if;
  perform pg_advisory_xact_lock(48310952);
  update teambrief_private.invited_account_setup s set completed_at=clock_timestamp()
    from auth.users u, teambrief_private.venue_invites i
    where u.id=p_user and u.email_confirmed_at is not null and nullif(u.encrypted_password,'') is not null
      and lower(u.email)=i.email and i.email=s.email and i.token=p_token
      and i.revoked_at is null and i.accepted_at is null and i.expires_at > clock_timestamp();
  if not found then raise exception 'Invitation unavailable for password setup.'; end if;
  update public.profiles set display_name=btrim(p_name) where id=p_user;
end;
$$;
revoke execute on function teambrief_private.invited_account_needs_password(text,text),
  public.complete_teambrief_invite_password(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.complete_teambrief_invite_password(uuid,uuid,text) to service_role;

create or replace function public.teambrief_invite_action(p_venue uuid,p_action text,p_email text default null,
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
  if v_target.id is null or nullif(v_target.encrypted_password,'') is null then
    insert into teambrief_private.invited_account_setup(email) values (v_email) on conflict (email) do update set completed_at=null;
  end if;
  return jsonb_build_object('id',v_invite.id,'email',v_email,'token',v_invite.token,
    'setup',teambrief_private.invited_account_needs_password(v_email,v_target.encrypted_password),
    'new_user',v_target.id is null);
end;
$$;

create or replace function public.accept_teambrief_invite(p_token uuid,p_name text default null) returns uuid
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
  if teambrief_private.invited_account_needs_password(v_invite.email,v_user.encrypted_password) then raise exception 'Set a password before accepting the invitation.'; end if;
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

create or replace function public.teambrief_invite_needs_setup(p_token uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_password text; v_email text;
begin
  select u.encrypted_password, i.email into v_password,v_email
  from auth.users u join teambrief_private.venue_invites i on i.email=lower(u.email)
  where u.id=auth.uid() and u.email_confirmed_at is not null and i.token=p_token
    and i.revoked_at is null and i.accepted_at is null and i.expires_at > statement_timestamp();
  if not found then
    raise exception using errcode='42501', message='Invitation unavailable for this account.';
  end if;
  return teambrief_private.invited_account_needs_password(v_email,v_password);
end;
$$;


commit;
