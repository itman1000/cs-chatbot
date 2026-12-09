begin;

alter table cs_private.installations add column key_version integer not null default 1;
grant select (id, bot_id, origin, key_version, revoked_at) on cs_private.installations to authenticated;
create policy member_installations on cs_private.installations for select to authenticated
  using (bot_id in (select m.bot_id from cs_private.bot_members m where m.user_id=(select auth.uid())));

create function public.cs_admin_installations(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from cs_private.bots b where b.id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',i.id,'origin',i.origin,
    'version',i.key_version,'revoked',i.revoked_at is not null) order by i.revoked_at nulls first,i.origin,i.id),'[]')
    from cs_private.installations i where i.bot_id=bot);
end $$;

-- The request UUID also identifies the new installation. A replay never issues a second key.
create function public.cs_register_installation(actor uuid,bot uuid,installation uuid,site_origin text,key_digest text)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  insert into cs_private.installations(id,bot_id,origin,key_hash) values(installation,bot,site_origin,key_digest)
    on conflict (id) do nothing;
  if found then return true; end if;
  if exists(select from cs_private.installations i where i.id=installation and i.bot_id=bot and i.origin=site_origin)
    then return false; end if;
  raise sqlstate 'PT409' using message='installation_conflict';
end $$;

create function public.cs_change_installation_key(actor uuid,bot uuid,installation uuid,expected_version integer,
  key_digest text) returns void
language plpgsql security definer set search_path='' as $$
declare site cs_private.installations;
begin
  perform cs_private.require_member(actor,bot);
  select * into site from cs_private.installations i where i.id=installation and i.bot_id=bot for update;
  if not found then raise sqlstate 'PT404' using message='not_found'; end if;
  if key_digest is null and site.revoked_at is not null and site.key_version-1=expected_version then
    return;
  end if;
  if site.revoked_at is not null or site.key_version <> expected_version then
    raise sqlstate 'PT409' using message='installation_conflict';
  end if;
  update cs_private.installations set key_version=key_version+1,
    key_hash=coalesce(key_digest,key_hash), revoked_at=case when key_digest is null then now() end
    where id=installation;
end $$;

revoke all on function public.cs_admin_installations(uuid) from public,anon,authenticated;
grant execute on function public.cs_admin_installations(uuid) to authenticated;
revoke all on function public.cs_register_installation(uuid,uuid,uuid,text,text),
  public.cs_change_installation_key(uuid,uuid,uuid,integer,text) from public,anon,authenticated;
grant execute on function public.cs_register_installation(uuid,uuid,uuid,text,text),
  public.cs_change_installation_key(uuid,uuid,uuid,integer,text) to service_role;
commit;
