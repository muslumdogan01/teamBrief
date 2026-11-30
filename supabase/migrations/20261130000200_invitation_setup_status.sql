begin;

create function public.teambrief_invite_needs_setup(p_token uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_password text;
begin
  select u.encrypted_password into v_password
  from auth.users u join teambrief_private.venue_invites i on i.email=lower(u.email)
  where u.id=auth.uid() and u.email_confirmed_at is not null and i.token=p_token
    and i.revoked_at is null and i.accepted_at is null and i.expires_at > statement_timestamp();
  if not found then
    raise exception using errcode='42501', message='Invitation unavailable for this account.';
  end if;
  return nullif(v_password,'') is null;
end;
$$;

revoke execute on function public.teambrief_invite_needs_setup(uuid) from public, anon, authenticated;
grant execute on function public.teambrief_invite_needs_setup(uuid) to authenticated;

commit;
