# Supabase preparation review

The local-only connection described in the historical checks below was verified on 15 November 2026. For the hosted demo, see the [online demo setup](../README.md#invite-only-online-demo) before linking or applying migrations. Existing browser demo records are untouched. No cloud project was linked or accessed; the existing migration was not reapplied or reset for this connection work.

## Files and verification status

- `migrations/20261113000100_teambrief_schema.sql`: applied successfully by local Supabase startup; migration table contains `20261113000100` and all six application tables exist.
- `tests/database/access.sql`: executed **unchanged** with container `psql -X -v ON_ERROR_STOP=1`; exit code 0, 34 positive assertions and 32 expected-denial checks passed (66 total). Output ended with `ROLLBACK` and `Access checks passed; fixtures rolled back.`
- `config.toml`: generated local configuration, project ID `teambrief`, PostgreSQL major version 17. Migrations/tests were preserved. Seeding is disabled because the project has no seed file.
- `.gitignore`: generated Supabase ignore rules for transient/local files.

Environment: Node v22.19.0; Docker Client/Server 29.9.3; Supabase CLI 3.1.0 installed as a project devDependency. No containers or volumes existed before startup; no reset was used. Container `psql` provides the PostgreSQL client without a host installation.

At the initial schema checkpoint, post-test database checks confirmed zero fixture auth users, zero application rows, RLS enabled on all six tables, and `decisions_guard` enabled. The database now intentionally contains three fictional local accounts, their pub memberships and retained fictional HTTP test reports/history. At the initial schema checkpoint, the frontend suite passed 14/14 and `npm run build` passed. After frontend connection, all 19 tests and the production build passed; all 66 SQL checks were rerun successfully without resetting the existing database. A post-test diagnostic query initially needed an explicit PostgreSQL `char` to `text` cast; the corrected diagnostic passed. This was not a migration or access-test failure.

## Repeat local execution

Run from the project root with Docker Desktop running. On this machine Docker binaries are under `/Applications/Docker.app/Contents/Resources/bin`; add that directory to PATH if necessary.

```sh
npx --no-install supabase start --exclude realtime,imgproxy,mailpit,postgres-meta,studio,edge-runtime,logflare,vector,supavisor
docker exec -i supabase_db_teambrief psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/database/access.sql
```

Startup applies pending migrations when initializing the new local database. For an existing database, inspect migration state and data before applying any further migration; do not reset existing data. The tests require the trusted local owner to insert fixture auth users, switch roles and set up historical data. They roll back fixtures and helpers, and unexpected failures stop execution. Do not run them on a live project. Startup may display local credentials: keep that output private. Local services were left running after verification; `npx --no-install supabase stop` stops this project while retaining its data (do not use `--no-backup`).

## TypeScript mapping

| Demo TypeScript | SQL | Notes |
| --- | --- | --- |
| No pub model | `venues`, `venue_memberships` | Active membership scopes every pub read/write. |
| `employee` / `manager` | `staff` / `manager` | Mapped by `src/backend.ts`. No demo selector may grant a server role. |
| Fixed `Müslüm` / `Alex` names | `profiles`, actor UUIDs linked to memberships | Authentication identity replaces fixed names; profile SELECT currently exposes only the caller's profile. Connected screens display other actors as account UUIDs; no profile policy was expanded. |
| `Report`, camelCase fields | `incident_reports`, snake_case fields | Required text, past incident time, original `pending_review` status; author/time stamped by server. |
| `Decision` union | `decisions` with `kind` constraints | One decision per report; ban requires severity, instructions and future review time; no-ban fields must be NULL. |
| Optional nested `lifted` | `lifted_by`, `lifted_at`, `lift_reason` | Manager-only, reason required, one lift; original decision immutable. |
| Decision/lift fields in one object | `decision_history` | Server adds `created`/`lifted` events atomically; clients cannot edit history. |
| Active when no `lifted` | `kind = 'ban' AND lifted_at IS NULL` | Review time never automatically lifts a ban. |

Incident types match exactly: `aggressive_behaviour`, `causing_disturbance`, `intoxication`, `rule_violation`, `other`. Severity is `low`/`medium`/`high`; status is `pending_review`; decision kinds are `ban`/`no-ban`. SQL history adds `created`/`lifted` codes. No enum translation is needed except the explicit employee/staff role mapping.

SQL enforces field length limits matching the UI (label 100, appearance 2000, description/reasons/instructions 10000); TypeScript validation functions alone do not enforce these limits. SQL also requires lift time >= decision time, unlike the current TypeScript parser. The separate `src/backend.ts` adapter handles SQL UUIDs, venue IDs, actors and field names; existing demo objects are not inserted. No automatic localStorage import is provided.

## Access review (source-level conclusions)

All six tables enable RLS. Client table grants are SELECT-only; writes go through explicitly granted security-definer RPCs with empty search paths and fully qualified table names. Anonymous clients have no table/RPC grants. Service-role and database-owner credentials bypass this client boundary and must remain trusted.

- **Other pubs:** every report/decision/history SELECT requires active membership in that pub. RPCs check the requested pub; composite foreign keys prevent a decision from linking to another pub's report. A manager in A is not a manager in B unless separately assigned there.
- **Self-promotion:** no client INSERT/UPDATE/DELETE grant or write policy exists for memberships. Auth signup creates only a profile; metadata does not assign roles. Role provisioning and changes require trusted administration.
- **Staff manager actions:** creating decisions and lifting bans both require an active manager membership, checked by RPC and trigger. Staff can submit reports but cannot create or lift decisions. Actors and timestamps are assigned server-side.
- **Privacy within a pub:** staff read their own full reports; managers read their pub's full reports. All active members see active decisions. Cross-author identifying report fields are available only through `get_active_decision_incidents`, which excludes description and reporter identity. History is restricted to managers and the report author. The connected frontend uses this projection for active people and never fetches cross-author full reports for staff.
- **History:** original reports and history reject updates/deletes; decisions reject deletion and changes beyond the single lifting transition. Audit insertion happens in the same transaction.

No concrete cross-pub/self-promotion/staff-escalation defect was identified in the source review; the corresponding SQL checks also passed against the local database. The SQL checks exercise PostgreSQL roles and RLS directly. The additional HTTP/JWT suite now also verifies real staff/manager sessions and RPC permissions. RLS is not forced for table owners, which permits the narrowly scoped security-definer helpers to check membership without recursive policies; owner/service credentials are outside the untrusted client threat model.

## Access test scope and remaining checks

The SQL file preserves the existing cross-pub, self-promotion, staff decision/lift denial, direct-write denial, manager success, duplicate-decision and lifting checks. It additionally covers:

- Two staff in pub A: only the author can read the full original report, before and after review.
- The other staff can read an active ban and its service instructions, plus the identifying summary RPC. An exact JSON key allowlist checks that the RPC exposes neither the incident description nor reporter identity (and catches any extra columns).
- After lifting, the other staff loses both decision and summary access; author and manager retain decision history, including creation and lifting events.
- Inactive author and inactive non-author cannot read a still-active ban or use the summary RPC.
- Anonymous clients are denied SELECT on all six application tables and execution of all four public application RPCs, with auth identity cleared.
- Blank ban reason, NULL/blank instructions and past review time fail constraint checks and leave no decision behind.
- A review-overdue ban remains visible as active in the decisions table and summary RPC.

Assertions run under `authenticated`/`anon` with test auth identities; setup uses a trusted role. The overdue fixture emulates a historical decision without waiting: the owner briefly disables only `decisions_guard` for one historical INSERT, then immediately re-enables it. CHECK constraints and the audit trigger remain active; this setup and all fixtures are inside the rollback transaction. This does not test client creation of a past-dated ban (which is separately required to fail).

The local environment is now operational; migration and access-test database execution are complete. No migration or access-test edits, security relaxations or expectation changes were required for the successful run.

## Connected local fixtures and HTTP checks

Run `npm run prepare:local` from the repository root. This separate Node script discovers only the local stack, enforces an http localhost/127.0.0.1 URL, creates marked fictional accounts with Auth Admin, and provisions the sample pub/memberships through trusted local container SQL. It writes only the client URL/anon key to ignored `.env.local`. Re-running was verified and preserves reports/decisions; existing unrelated accounts are not reassigned. See the root README for the three login emails. The test password is read at runtime from ignored `.env.test.local` (`TEAMBRIEF_LOCAL_TEST_PASSWORD`); no password value is committed.

`npm run test:local` passed with actual password sign-in and bearer JWTs over local HTTP: membership mapping, rejected self-promotion, staff decision/lift denial, own-versus-other report privacy, active summary's exact field allowlist, manager ban/no-ban creation and lifting, author/manager history, unassigned-pub denial, sign-out denial and wrong-password handling. It uses the same adapter as the frontend. Fictional integration reports/history are retained, and test bans are lifted. No privileged key is used by frontend code or this HTTP test suite.

DOM tests verify login errors, logout, no-membership denial, account switching and late old-user responses. Full browser visual interaction was unavailable (no browsers exposed by the computer-use tool). Still pending: manager demotion and concurrent revocation/decision races; broad HTTP/JWT parity with every SQL edge case. No cloud operations, migration reapplication or data reset occurred.

## Incident photo storage

Apply pending migrations with `npx --no-install supabase migration up --local` and keep `storage-api` enabled. The photo migrations create a private bucket, a protected upload reservation and a per-report attachment. The download policy applies the same attachment access rules to both the authenticated download and the object-info check used by hosted Storage. After applying the migrations, run the existing `access.sql` command above and `npm run test:local:photos`. Use `npm run cleanup:local:photos` to clear abandoned and expired staged data through the Storage API. See the root README for workflow and cleanup details.

## Lift update history

The history RPC returns the selected pub’s lift updates, service notes, photo paths and the caller’s read receipts. Search uses the existing person label and short physical description. The unread total counts the full pub history for the signed-in account. A private photo remains available to active members of that pub when an existing lift update links to its incident. The same access check applies to downloads and object info. Incident details, private lift reasons, bucket listing and signed URL permissions retain their existing access rules.

## Account administration

### Local verification

Use the existing local Docker project. Add the following development settings to the
ignored `supabase/functions/.env` and keep the SMTP target on the local Docker network.

```dotenv
TEAMBRIEF_APP_ORIGIN=http://127.0.0.1:5173
TEAMBRIEF_SMTP_HOST=inbucket
TEAMBRIEF_SMTP_PORT=1025
TEAMBRIEF_SMTP_FROM=teambrief@teambrief.test
```

Restart local Supabase with its volumes retained so Auth, Mailpit and Edge Runtime
pick up their configuration. A minimal invocation is `npx --no-install supabase start
-x realtime,imgproxy,postgres-meta,studio,logflare,vector,supavisor`. Run
`npx --no-install supabase migration up --local` for any pending local migrations.
Start Vite at `http://127.0.0.1:5173` and open the Mailpit inbox at
`http://127.0.0.1:54324`. Run `npm run test:local:accounts` against the local stack
using only its fictional accounts. The test creates fictional pubs and retains its
audit/history. It can set up a fictional first Owner when no Owner exists. The suite
uses a separate per-run Owner grant and removes that grant at the end so repeated
runs exercise the real rate limits without using an existing account's quota.

To initialize the first Owner intentionally, create or locate a verified Auth
account and supply that account's exact UUID to
`npm run owner:bootstrap:local -- <verified Auth user UUID>`. The database command
is restricted to a trusted database operator. The Owner record is separate from
pub memberships, so an Owner needs a pub membership to use its incident features.

### Production setup for a later authorized rollout

1. Confirm the intended production project and final HTTPS app origin. Have an
   authorized migration operator review and apply the account migrations before
   exposing the Administration interface.
2. Configure Supabase Auth for email/password, disable public signup and anonymous
   sign-ins, enable email confirmation, and set a 12-character minimum password.
   Configure secure password changes and retain confirmation for both addresses
   on an email change. Set the Auth Site URL to the exact production app origin.
   Add the exact recovery URL at that origin with path and query
   `/?account=recovery`. Avoid wildcard redirects and disable SMTP click tracking so
   links reach the intended callback unchanged.
3. Set up verified-sender custom SMTP for Supabase Auth recovery emails. Configure
   the Edge Function with the same exact app origin in `TEAMBRIEF_APP_ORIGIN` and set
   `TEAMBRIEF_SMTP_HOST`, `TEAMBRIEF_SMTP_PORT`, `TEAMBRIEF_SMTP_FROM`,
   `TEAMBRIEF_SMTP_USER` and `TEAMBRIEF_SMTP_PASSWORD` as server-side secrets where
   appropriate. Set `TEAMBRIEF_SMTP_SECURE=true` for implicit TLS, or use a STARTTLS
   port such as 587. The function uses Supabase's server-provided service role for
   generating account setup proofs. The function gateway is configured with
   `verify_jwt = false` to support current signing keys, and its database RPC
   verifies the caller's authenticated authorization before sending any message.
4. Deploy `account-invites` to the verified project with the configured secrets.
   Verify the first Owner's exact Auth UUID and confirmed email in the dashboard.
   From a trusted SQL session authenticated as the migration/database operator,
   run `select teambrief_private.bootstrap_owner('<explicit Auth user UUID>'::uuid);`.
   The command is idempotent for the same first Owner UUID and rejects a second
   bootstrap. The audited bootstrap identifies the chosen account and records
   that the grant came from a trusted database operator.
5. After the application deployment has been authorized, verify Administration,
   invitation and recovery with explicitly approved recipients before sending
   general invitations. Never put SMTP or privileged Supabase keys into Vite or
   browser configuration.

## Owner incident deletion

Administration offers report search and deletion for the selected pub to Owners.
The database compares the confirmed label and linked-data summary while holding
the incident and decision locks. It removes the report and its dependencies in
one transaction, retaining the Owner UUID, timestamp, pub UUID, report UUID and
reason in the private deletion audit. Supabase Storage deletion runs separately.
A failed or interrupted cleanup stays visible in Administration for retry, even
after signing out. Existing backups may still contain the original data.

Apply the new migration to the local stack with
`npx --no-install supabase migration up --local`. With local Storage running,
serve `incident-cleanup` through the local Edge Runtime using the existing
`TEAMBRIEF_APP_ORIGIN` secret. Run `npm run test:local:incident-deletion` against
the fictional local fixture accounts. The test briefly installs a Storage
failure trigger scoped to a single synthetic object and removes the trigger
after testing. The synthetic deletion audit remains available for inspection.

For a separately authorized rollout, the frontend requires both the migration
and the `incident-cleanup` Edge Function. It uses the same server-side
`TEAMBRIEF_APP_ORIGIN` as `account-invites`. The Edge Function checks Owner access
using the caller's Auth context before invoking the service-role Storage API.
