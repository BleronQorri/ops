---
name: set_multi_bp_plugin_states
summary: THROWAWAY — hand-set IT Smart Receipts plugin states on a staging provider for the multi billing profile test
domain: e-invoicing
country: IT
integration: smart_receipts
integrator: invopop
env: staging
access: write
tier: staging
kind: runbook
lang: js
asks: true
examples:
  - args: ""
    note: asks for the provider id and whether to write, then offers the scenario menu until you quit
  - args: "557 status"
    note: read-only; plugins, open issues and credential expiry per billing profile
  - args: "--dry-run true 557 20"
    note: print the SQL for one scenario, write nothing
  - args: "--dry-run false 557 set active paused disabled"
    note: any mix of states; "-" leaves a profile alone
related: [wipe_provider_einvoicing, deregister_invopop_suppliers]
---
# set_multi_bp_plugin_states

**Throwaway.** Written on 2026-11-11 for the manual test of the multi billing
profile e-invoicing pages (flag `ORION_E_INVOICING_MULTIPLE_BILLING_PROFILES`,
Italy, eng-pierogi). Delete it once that work has shipped.

Each scenario puts a provider's Smart Receipts plugins into a known state by
writing to the `accounting_documents` database, so the manage page, banners and
setup links can be checked in the partner app without waiting for Invopop.

## What it does

Run with no arguments it asks for the provider id and whether to write, shows
the provider's plugins, then offers the scenario menu again after each one, so a
single session walks the whole test. `--help` lists every scenario and state.
The namespace defaults to `eng-pierogi`.

Profiles are ordered default plugin first, then by plugin id: BP 1, BP 2, BP 3.
Every run is one transaction that first closes the plugin's open integration
issues, then writes the state, then prints `status`.

### States

| State | `plugin_status` / third party | Also sets |
|---|---|---|
| `active` | enabled / enabled | credentials renewed now |
| `pending` | pending / disabled | |
| `failed` | failed / disabled | |
| `failed-taxid` | failed / disabled | issue `smart_receipts_tax_id_already_registered` |
| `paused` | paused / enabled | paused 1 day ago, credentials renewed 91 days ago, issue `smart_receipts_credentials_expired` |
| `expiring` | enabled / enabled | credentials renewed 80 days ago (10 days left) |
| `disabled` | disabled / revoked | credentials renewed now |
| `renewed-paused` | paused / enabled | credentials renewed now, expired issue still open (webhook not landed yet) |

Tables written: `account_configuration_plugins`,
`e_invoice_it_smart_receipts_configuration`, `einvoice_integration_issues`.

## Scenarios

Scenarios are numbered 1 to 31 in the order the menu lists them; `--help` prints
the current list, which is the source of truth if this table drifts. States are
BP 1 / BP 2. The URL of every setup or disable link must carry the profile's
`legalEntityId`.

### One billing profile

| # | State | Expected in the app |
|---|---|---|
| 1 | active | Header Active, no banner. Also the start for header Disable, a real Invopop deregistration |
| 2 | paused | Action required, yellow "Credentials expired", Renew credentials; red "AdE: renew now" pill |
| 3 | failed | Action required, red "Connection failed", Try again |
| 4 | pending | Pending, yellow connecting banner, Continue setup. Also for closing the wizard |
| 5 | disabled | Inactive, lavender "Integration disabled", Activate now. Also for the intro call to action |
| 6 | failed-taxid | "This tax ID is already registered with AdE by another account…", not "Unknown error" |
| 7 | expiring | Yellow "Your AdE credentials expire in 10 days", Renew credentials |

Not settable here: no profile at all, KYC in progress, flag off.

### Several billing profiles, one with a problem

A third profile stays active.

| # | States | Expected in the app |
|---|---|---|
| 8 | active / active | Header Active, no banner, each row Disable only. Also for row Disable and the Activity tab |
| 9 | active / paused | Generic "Connection verification failed" banner; Review details and the row menu open BP 2's renewal; expiry pill targets BP 2 |
| 10 | active / pending | No banner; Continue setup on BP 2 only |
| 11 | active / failed | Generic failure banner; Review details opens BP 2's setup |
| 12 | active / disabled | No banner; Activate now on BP 2 only |
| 13 | expiring / active | Warning names BP 1 and the days left |
| 14 | paused / expiring | Generic failure banner wins over the expiry warning |
| 15 | pending / failed | Header Action required; generic failure banner for BP 2 |
| 16 | disabled / paused | Header Action required; generic failure banner for BP 2 |
| 17 | renewed-paused / active | Record what BP 1's row and the header show |

### Several billing profiles, two with a problem

A third profile stays active. The banner counts the profiles and Review details
opens the review page, `/add-ons/integration/<slug>/review`.

| # | States | Expected in the app |
|---|---|---|
| 18 | failed / failed | Banner counts 2; review page lists 2 "Connection failed" rows |
| 19 | paused / paused | Banner counts 2; review page lists 2 "Credentials expired" rows, each opening its renewal |
| 20 | failed / paused | Banner counts 2; review page lists one of each |
| 21 | failed-taxid / paused | Banner counts 2; BP 1's Review opens the full setup with the issue, BP 2's its renewal |
| 22 | failed / expiring | Banner names BP 1 only; the expiry warning is hidden |

### Several billing profiles, every one with a problem

| # | States (third profile) | Expected in the app |
|---|---|---|
| 23 | failed / failed (failed) | Banner counts all; each Review opens the simplified retry |
| 24 | failed / paused (failed-taxid) | Banner counts all; review page lists 2 "Connection failed" and 1 "Credentials expired" |
| 25 | failed-taxid / failed (failed) | Banner counts all; review page lists them all |
| 26 | failed-taxid / failed-taxid (failed-taxid) | Banner counts all; review page lists them all |
| 27 | paused / paused (paused) | Generic failure banner counting all; review page lists them as "Credentials expired" |
| 28 | disabled / disabled (disabled) | Inactive, one lavender "Integration disabled" banner (with icon, no button), rows Activate now |

### Several billing profiles, failed with a known issue

The case the design draws: the tax authority's reason is recorded, here the
tax-id issue. A third profile stays active. Review opens the wizard on its
overview; the issue shows one step later, on the billing details.

| # | States | Expected in the app |
|---|---|---|
| 29 | active / failed-taxid | Generic failure banner; Review details opens BP 2's setup; after Continue, billing details shows "We found 1 issue with your details" and the tax-id message |
| 30 | failed-taxid / failed-taxid | Banner counts 2; review page lists 2 "Connection failed"; each Review, then Continue, shows the issue |
| 31 | failed-taxid / failed | Banner counts 2; BP 1's billing details shows the issue, BP 2's shows no banner |

## Safety

These states exist in our database only. Invopop is not told, so anything that
talks to Invopop from a hand-set state fails, and that is an artefact, not a bug:

- **Setup from `failed`, `pending` or `disabled`** → Invopop rejects with
  "supplier already registered in a different workspace or with a different
  entry" (warn log `Smart Receipts supplier registration rejected`). The wizard
  shows no error and leaves Continue greyed while it polls.
- **Credentials submit from `pending`** → `Failed to resolve
  submitSmartReceiptsCredentials operation`, reason `meta_not_found`.
- **Real Disable, then setup again within a minute** → rejected once; worked
  after the second `SUPPLIER_DEREGISTRATION_SUCCESSFUL` webhook.
- **Renewal from `paused` or `expiring`** works for real, on a plugin that was
  genuinely set up first.

To get a profile genuinely connected again, disable it for real from the app
(that voids the supplier at Invopop), wait a minute, then run setup.

The person testing also acts on the provider between resets, so read `status`
before each reset to record what their action changed.

## Prereqs

- VPN up, `houston` authenticated; the script calls `houston psql eng-pierogi … --write`.
- A provider with an Italian billing profile already set up for e-invoicing
  through the app, so the plugin and its Smart Receipts configuration row exist.
- For a second billing profile the provider needs payments enabled
  (`providers.fresha_pay`). On provider 557 the `payments_activated` event was
  dead-lettered with `InvalidBillingStatusError` because billing was not set up
  yet when Adyen verification passed; it was fixed by running
  `FreshaPay::EnableFreshaPayTransaction` for that provider on a
  `partners-app-kafka-consumer` pod.

## Output

Each run prints the plugins with status, open issues, credential expiry and
grace end, then the location count per legal entity. Watch
`env:eng-pierogi service:accounting-documents status:(warn OR error)` in
Datadog while testing; Kafka `not_leader_for_partition` bursts there are noise.
