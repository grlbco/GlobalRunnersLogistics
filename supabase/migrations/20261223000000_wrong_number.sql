-- "Wrong number": the recruiter called and the number is dead. The assistant asks for the right one by email,
-- once a day for 7 days. "New number": the driver sent it, the team calls them.
-- Run this BEFORE deploying the code that reads these columns.

-- Numbers that turned out not to work (never texted, never prefilled), and when the current round of emails started.
alter table public.contacts add column if not exists bad_phones text[] not null default '{}';
alter table public.contacts add column if not exists phone_fix_started_at timestamptz;

alter table public.contacts drop constraint if exists contacts_stage_check;
alter table public.contacts add constraint contacts_stage_check check (stage in ('new','contacted','replied','interested','form_sent','chasing','to_call','bad_number','new_number','applied','qualified','documents','sent_to_ken','hired','nurture','not_fit','not_interested','unsubscribed','bounced'));

alter table public.followups drop constraint if exists followups_kind_check;
alter table public.followups add constraint followups_kind_check check (kind in ('nudge','chase','chase_extra','nurture','phone_fix'));

-- Reports count the two new stages as stages a driver reached, right after "To call"
do $$
declare d text;
begin
  d := pg_get_functiondef('public.crm_report(timestamptz)'::regprocedure);
  if position('''bad_number''' in d) = 0 then
    d := replace(d, '''to_call'',', '''to_call'',''bad_number'',''new_number'',');
    execute d;
  end if;
end $$;
