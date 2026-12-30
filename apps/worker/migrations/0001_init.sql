-- LeadForge schema for Cloudflare D1 (SQLite).
-- Ids are UUID text, timestamps ISO-8601 UTC text (the same shape as JavaScript's
-- toISOString, so they compare correctly), booleans 0/1, JSON as text.

create table organizations (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  name text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table users (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  org_id text not null references organizations(id),
  email text not null,
  name text,
  role text not null check (role in ('admin','ae','ops')),
  password_hash text,
  is_active integer not null default 1,
  last_login_at text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create unique index idx_users_email_lower on users (lower(email));

create table campaigns (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  org_id text not null references organizations(id),
  name text not null,
  icp_filter text not null default '{}',
  active integer not null default 1,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table companies (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  org_id text not null references organizations(id),
  domain text not null unique,
  name text not null,
  industry text,
  employee_count integer,
  revenue_band text,
  funding_stage text,
  tech_stack text not null default '[]',
  source text not null default 'apollo',
  raw_enrichment text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  enriched_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table leads (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  org_id text not null references organizations(id),
  company_id text not null references companies(id),
  campaign_id text references campaigns(id),
  full_name text not null,
  title text,
  email text not null,
  linkedin_url text,
  email_verified integer not null default 0,
  stage text not null default 'new'
    check (stage in ('new','enriched','researched','scored','outreach_drafted',
                     'outreach_sent','replied','booked','won','lost','unsubscribed')),
  do_not_contact integer not null default 0,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create unique index idx_leads_email_lower on leads (lower(email));
create index idx_leads_org_created on leads(org_id, created_at desc);
create index idx_leads_company on leads(company_id);
create index idx_leads_campaign on leads(campaign_id);

create table enrichment_data (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  lead_id text not null unique references leads(id),
  seniority text,
  department text,
  hiring_signals text not null default '[]',
  news_triggers text not null default '[]',
  enriched_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

create table research_briefs (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  lead_id text not null references leads(id),
  summary text not null,
  personalization_angles text not null default '[]',
  insufficient_signal integer not null default 0,
  model_used text,
  prompt_version text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index idx_research_briefs_lead_created on research_briefs(lead_id, created_at desc);

create table lead_scores (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  lead_id text not null references leads(id),
  fit_score integer not null,
  intent_score integer not null,
  gap_score integer not null,
  contactability_score integer not null,
  engagement_score integer not null,
  total_score integer not null,
  tier text not null check (tier in ('hot','warm','cool')),
  scoring_version text not null default 'v1',
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index idx_lead_scores_lead_created on lead_scores(lead_id, created_at desc);

create table outreach_messages (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  lead_id text not null references leads(id),
  sequence_step integer not null default 1,
  subject text not null,
  body text not null,
  -- 'approved' = claimed for sending (claimed_at), not yet confirmed as sent
  status text not null default 'draft' check (status in ('draft','approved','sent','rejected')),
  approved_by text references users(id),
  claimed_at text,
  sent_at text,
  opened_at text,
  replied_at text,
  bounced integer not null default 0,
  prompt_version text not null,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index idx_outreach_lead_step on outreach_messages(lead_id, sequence_step);

create table follow_ups (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  lead_id text not null references leads(id),
  scheduled_for text not null,
  status text not null default 'pending' check (status in ('pending','sent','skipped_replied','skipped_dnc'))
);

create table activity_log (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  lead_id text not null references leads(id),
  actor text not null,
  action text not null,
  detail text,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
create index idx_activity_lead on activity_log(lead_id);

create table pipeline_errors (
  id text primary key default (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-'||substr('89ab',1+(random()&3),1)||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6)))),
  stage text not null,
  payload text,
  error_message text,
  resolved integer not null default 0,
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

insert into organizations (name) values ('Default Agency');
