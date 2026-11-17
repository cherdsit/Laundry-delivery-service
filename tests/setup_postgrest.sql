-- Role PostgREST connects as (Supabase calls it 'authenticator'). Local testing only.
do $$ begin if not exists (select 1 from pg_roles where rolname = 'authenticator') then create role authenticator noinherit login password 'authpw'; end if; end $$;
grant anon, authenticated, service_role to authenticator;
