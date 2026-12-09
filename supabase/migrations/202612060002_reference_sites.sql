begin;

create table cs_private.reference_sites (
  id uuid primary key default gen_random_uuid(),
  bot_id uuid not null references cs_private.bots(id) on delete cascade,
  url text not null check (octet_length(url) <= 2048 and url ~ '^https?://'),
  unique (bot_id, url)
);
alter table cs_private.reference_sites enable row level security;
grant select on cs_private.reference_sites to authenticated;
create policy member_reference_sites on cs_private.reference_sites for select to authenticated
  using (bot_id in (select m.bot_id from cs_private.bot_members m where m.user_id = (select auth.uid())));

create function public.cs_admin_reference_sites(bot uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
begin
  if not exists(select from cs_private.bots b where b.id=bot) then
    raise sqlstate 'PT404' using message='not_found';
  end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'url',s.url) order by s.url,s.id),'[]')
    from cs_private.reference_sites s where s.bot_id=bot);
end $$;

create function public.cs_add_reference_site(actor uuid, bot uuid, site_url text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  insert into cs_private.reference_sites(bot_id,url) values (bot,site_url)
    on conflict (bot_id,url) do nothing;
  return found;
end $$;

create function public.cs_remove_reference_site(actor uuid, bot uuid, site uuid) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform cs_private.require_member(actor,bot);
  delete from cs_private.reference_sites s where s.bot_id=bot and s.id=site;
  return found;
end $$;

revoke all on function public.cs_admin_reference_sites(uuid),
  public.cs_add_reference_site(uuid,uuid,text), public.cs_remove_reference_site(uuid,uuid,uuid)
  from public,anon,authenticated;
grant execute on function public.cs_admin_reference_sites(uuid) to authenticated;
grant execute on function public.cs_add_reference_site(uuid,uuid,text),
  public.cs_remove_reference_site(uuid,uuid,uuid) to service_role;
commit;
