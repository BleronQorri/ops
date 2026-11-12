#!/usr/bin/env node
"use strict";

// set_multi_bp_plugin_states — put a staging provider's IT Smart Receipts plugins into a known
// state, one test scenario at a time, so the multi billing profile pages can be checked by hand.
//
// THROWAWAY: written for the multi billing profile test (2026-11). Delete once that has shipped.
//
// Self-contained on purpose: one directory, one entrypoint, no shared library.
//
// Transport: `houston psql <namespace> accounting-documents` — read-only for the status,
// `--write` for a scenario. Each scenario is ONE transaction.
//
// SAFETY:
//   * STAGING ONLY. Refuses --namespace production.
//   * Dry run unless the operator answers (or passes) --dry-run false.
//   * Writes only rows of the given provider's plugins. Invopop is never told, so setup or
//     credential submits from a hand-set state fail there; see AGENTS.md.
//
// Usage:
//   ./set_multi_bp_plugin_states.js                      asks for everything, then loops over scenarios
//   ./set_multi_bp_plugin_states.js 557                  asks which scenario
//   ./set_multi_bp_plugin_states.js 557 20               one scenario, then exit
//   ./set_multi_bp_plugin_states.js 557 set active paused disabled
//   ./set_multi_bp_plugin_states.js 557 status

const readline = require("readline/promises");
const { spawnSync } = require("child_process");

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const sgr = (code) => (s) => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = { header: sgr("1;37"), cmd: sgr("33"), faint: sgr("2"), ok: sgr("32"), bad: sgr("31"), warn: sgr("1;33") };

const DB = "accounting-documents";
const DEFAULT_NAMESPACE = "eng-pierogi";
const PROD_NAMESPACES = new Set(["production", "prod"]);

const STATES = {
  active: "enabled / enabled, credentials renewed now",
  pending: "pending / disabled",
  failed: "failed / disabled, no issue",
  "failed-taxid": "failed / disabled + tax id already registered issue",
  paused: "paused / enabled, credentials expired 1 day ago + expired issue",
  expiring: "enabled / enabled, credentials expire in 10 days",
  disabled: "disabled / revoked",
  "renewed-paused": "paused / enabled, credentials renewed now, expired issue still open",
};

// states: BP 1, BP 2. `rest` is what any further profile gets (default: active).
// Scenarios are numbered in the order listed here, so the menu always counts 1, 2, 3, ….
const SCENARIOS = [
  { group: "One billing profile" },
  { states: ["active"], label: "Active; also the start for header Disable", expect: "Header Active, no banner" },
  { states: ["paused"], label: "Credentials expired", expect: "Action required, yellow Credentials expired banner, Renew credentials, red expiry pill" },
  { states: ["failed"], label: "Connection failed", expect: "Red Connection failed banner, Try again" },
  { states: ["pending"], label: "Pending; also for closing the wizard", expect: "Pending, yellow connecting banner, Continue setup" },
  { states: ["disabled"], label: "Disabled; also for the intro call to action", expect: "Inactive, lavender Integration disabled banner, Activate now" },
  { states: ["failed-taxid"], label: "Failed, tax id already registered", expect: "Banner shows the tax-id message, not Unknown error" },
  { states: ["expiring"], label: "Expiring in 10 days", expect: "Yellow expiry warning, Renew credentials" },
  { group: "Several billing profiles, one with a problem (BP 1 / BP 2; a third stays active)" },
  { states: ["active", "active"], label: "All active; also for row Disable and the Activity tab", expect: "Header Active, no banner, rows offer Disable only" },
  { states: ["active", "paused"], label: "One expired; row Renew credentials and the expiry pill", expect: "Generic Connection verification failed banner; Review details and the row menu open BP 2's renewal" },
  { states: ["active", "pending"], label: "One pending; row Continue setup", expect: "No banner; Continue setup on BP 2 only" },
  { states: ["active", "failed"], label: "One failed; row Try again", expect: "Generic Connection verification failed banner; Review details opens BP 2's setup" },
  { states: ["active", "disabled"], label: "One disabled; row Activate now", expect: "No banner; Activate now on BP 2 only" },
  { states: ["expiring", "active"], label: "One expiring soon", expect: "Warning names BP 1 and the days left" },
  { states: ["paused", "expiring"], label: "One expired, one expiring", expect: "Generic failure banner wins over the expiry warning" },
  { states: ["pending", "failed"], label: "Precedence: pending and failed", expect: "Header Action required; generic failure banner for BP 2" },
  { states: ["disabled", "paused"], label: "Precedence: disabled and expired", expect: "Header Action required; generic failure banner for BP 2" },
  { states: ["renewed-paused", "active"], label: "Renewed but still paused", expect: "Record what BP 1's row and the header show" },
  { group: "Several billing profiles, two with a problem (BP 1 / BP 2; a third stays active)" },
  { states: ["failed", "failed"], label: "Two failed, one active", expect: "Banner counts 2 billing profiles; Review details opens the review page with 2 Connection failed rows" },
  { states: ["paused", "paused"], label: "Two expired, one active", expect: "Banner counts 2; review page lists 2 Credentials expired rows, each opening its renewal" },
  { states: ["failed", "paused"], label: "One failed, one expired, one active", expect: "Banner counts 2; review page lists one Connection failed and one Credentials expired" },
  { states: ["failed-taxid", "paused"], label: "One failed with the tax-id issue, one expired", expect: "Banner counts 2; BP 1's Review opens the full setup with the issue, BP 2's its renewal" },
  { states: ["failed", "expiring"], label: "One failed, one expiring, one active", expect: "Banner names BP 1 only; the expiry warning is hidden" },
  { group: "Several billing profiles, every one with a problem (a third follows the note)" },
  { states: ["failed", "failed"], rest: "failed", label: "All failed, no issue reported", expect: "Banner counts all; review page lists them all; each Review opens the simplified retry" },
  { states: ["failed", "paused"], rest: "failed-taxid", label: "All with a problem: failed, expired, third failed with the tax-id issue", expect: "Banner counts all; review page lists 2 Connection failed and 1 Credentials expired" },
  { states: ["failed-taxid", "failed"], rest: "failed", label: "All failed, different issues", expect: "Banner counts all; review page lists them all" },
  { states: ["failed-taxid", "failed-taxid"], rest: "failed-taxid", label: "All failed, same issue", expect: "Banner counts all; review page lists them all" },
  { states: ["paused", "paused"], rest: "paused", label: "All expired", expect: "Generic failure banner counting all; review page lists them as Credentials expired" },
  { group: "Several billing profiles, all disabled" },
  { states: ["disabled", "disabled"], rest: "disabled", label: "All disabled", expect: "Inactive, one lavender Integration disabled banner, rows Activate now" },
  { group: "Several billing profiles, failed with a known issue (the design's case; a third stays active)" },
  { states: ["active", "failed-taxid"], label: "One failed, issue known", expect: "Generic failure banner; Review details opens BP 2's setup; Continue, then billing details shows We found 1 issue with the tax-id message" },
  { states: ["failed-taxid", "failed-taxid"], label: "Two failed, issue known on both", expect: "Banner counts 2; review page lists 2 Connection failed; each Review, then Continue, shows We found 1 issue with the tax-id message" },
  { states: ["failed-taxid", "failed"], label: "Two failed, issue known on one only", expect: "Banner counts 2; BP 1's billing details shows We found 1 issue; BP 2's shows no banner" },
];
SCENARIOS.filter((s) => !s.group).forEach((s, index) => { s.key = String(index + 1); });
const byKey = new Map(SCENARIOS.filter((s) => s.key).map((s) => [s.key, s]));

function fail(message, code) {
  process.stderr.write(`${c.bad("error:")} ${message}\n`);
  process.exit(code);
}

function usage() {
  console.log(`set_multi_bp_plugin_states — hand-set a provider's Smart Receipts plugin states (STAGING only)

Usage:
  ./set_multi_bp_plugin_states.js [flags] [PROVIDER_ID] [SCENARIO | status | set STATE [STATE] [STATE]]

On a terminal it asks for what is left out: the provider id, whether to dry run, and the
scenario. With no SCENARIO it keeps offering the menu until you quit, so one session can walk
the whole test.

Flags:
  -n, --namespace NS     staging namespace (default ${DEFAULT_NAMESPACE}); production is refused
      --dry-run [BOOL]   true prints the SQL and writes nothing; false writes (default: asks, true off a terminal)
  -h, --help

Scenarios:
${SCENARIOS.map((s) => (s.group ? `\n  ${s.group}` : `    ${s.key.padEnd(11)} ${s.states.join(" / ").padEnd(28)} ${s.label}`)).join("\n")}

States (for "set"; "-" leaves a profile untouched):
${Object.entries(STATES).map(([k, v]) => `    ${k.padEnd(15)} ${v}`).join("\n")}

Profiles are ordered default plugin first, then by plugin id: BP 1, BP 2, BP 3.`);
}

function parseArgs(argv) {
  const opts = { namespace: DEFAULT_NAMESPACE, dryRun: null, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { usage(); process.exit(0); }
    else if (a === "--namespace" || a === "-n") {
      opts.namespace = argv[++i];
      if (!opts.namespace) fail(`${a} takes a value`, 2);
    } else if (a === "--dry-run") {
      const next = argv[i + 1];
      opts.dryRun = next === "true" || next === "false" ? argv[++i] === "true" : true;
    } else if (a.startsWith("--dry-run=")) opts.dryRun = a.slice(10) === "true";
    else if (a.startsWith("--")) fail(`unknown flag: ${a}`, 2);
    else opts.rest.push(a);
  }
  if (PROD_NAMESPACES.has(opts.namespace) || /prod/i.test(opts.namespace)) {
    fail(`refusing namespace ${opts.namespace}: this is for staging only`, 2);
  }
  return opts;
}

function psql(namespace, sql, write) {
  const args = ["psql", namespace, DB, ...(write ? ["--write"] : []), "--", "-At", "-F", " | ", "-v", "ON_ERROR_STOP=1", "-c", sql];
  const res = spawnSync("houston", args, { encoding: "utf8" });
  const lines = `${res.stdout || ""}`.split("\n").filter((l) => l.trim() && !/INFO houston|correlation_id/.test(l));
  if (res.status !== 0 || lines.some((l) => l.includes("!!!"))) {
    fail(`houston psql failed (is the VPN up?)\n${[...lines, res.stderr || ""].join("\n").trim()}`, 1);
  }
  return lines;
}

function readPlugins(namespace, providerId) {
  return psql(namespace, `
    select p.id, p.is_default, p.legal_entity_id, p.plugin_status, p.third_party_integration_status,
           coalesce((select string_agg(i.issue, ',') from einvoice_integration_issues i
                     where i.account_configuration_plugin_id = p.id and i.resolved_at is null), '-'),
           coalesce((c.credentials_renewed_at + interval '90 days')::timestamp(0)::text, '-'),
           coalesce((p.paused_sending_documents_at + interval '5 days')::timestamp(0)::text, '-')
    from account_configuration_plugins p
    left join e_invoice_it_smart_receipts_configuration c on c.plugin_id = p.id
    where p.provider_id = ${providerId} order by p.is_default desc, p.id;`).map((line) => {
    const [id, isDefault, legalEntityId, status, thirdParty, issues, expires, graceEnds] = line.split(" | ");
    return { id, isDefault: isDefault === "t", legalEntityId, status, thirdParty, issues, expires, graceEnds };
  });
}

function printStatus(plugins) {
  console.log(c.header("\n  BP  plugin  status / third party        open issues                              credentials expire    legal entity"));
  plugins.forEach((p, i) => {
    console.log(`  ${String(i + 1).padEnd(3)} ${p.id.padEnd(7)} ${`${p.status} / ${p.thirdParty}`.padEnd(27)} ${p.issues.padEnd(40)} ${p.expires.padEnd(21)} ${p.legalEntityId}${p.isDefault ? " (default)" : ""}`);
  });
}

function stateSql(providerId, pluginId, state, source) {
  const plugin = (status, thirdParty, pausedAt) =>
    `update account_configuration_plugins set plugin_status='${status}', third_party_integration_status='${thirdParty}', paused_sending_documents_at=${pausedAt}, updated_at=now() where id=${pluginId} and provider_id=${providerId};`;
  const renewed = (expr) =>
    `update e_invoice_it_smart_receipts_configuration set credentials_renewed_at=${expr}, updated_at=now() where plugin_id=${pluginId};`;
  const issue = (name) =>
    `insert into einvoice_integration_issues (account_configuration_plugin_id, issue, metadata, created_at, updated_at) values (${pluginId}, '${name}', '{"source":"${source}"}', now(), now());`;
  const yesterday = "now() - interval '1 day'";
  const byState = {
    active: [plugin("enabled", "enabled", "null"), renewed("now()")],
    pending: [plugin("pending", "disabled", "null")],
    failed: [plugin("failed", "disabled", "null")],
    "failed-taxid": [plugin("failed", "disabled", "null"), issue("smart_receipts_tax_id_already_registered")],
    paused: [plugin("paused", "enabled", yesterday), renewed("now() - interval '91 days'"), issue("smart_receipts_credentials_expired")],
    // 10 days and 1 hour left, so the count reads 10 while testing
    expiring: [plugin("enabled", "enabled", "null"), renewed("now() - interval '80 days' + interval '1 hour'")],
    disabled: [plugin("disabled", "revoked", "null"), renewed("now()")],
    "renewed-paused": [plugin("paused", "enabled", yesterday), renewed("now()"), issue("smart_receipts_credentials_expired")],
  };
  return [
    `update einvoice_integration_issues set resolved_at=now(), updated_at=now() where account_configuration_plugin_id=${pluginId} and resolved_at is null;`,
    ...byState[state],
  ];
}

function apply({ namespace, providerId, dryRun }, plugins, states, source) {
  const statements = [];
  const plan = [];
  plugins.forEach((p, i) => {
    const state = states[i];
    if (!state || state === "-") return;
    if (!STATES[state]) fail(`unknown state: ${state} (one of ${Object.keys(STATES).join(", ")})`, 2);
    plan.push(`BP ${i + 1} (plugin ${p.id}) → ${state}`);
    statements.push(...stateSql(providerId, p.id, state, source));
  });
  if (!statements.length) return console.log(c.warn("nothing to set"));
  console.log(`\n${c.header(plan.join("   "))}`);
  if (dryRun) {
    console.log(c.faint("dry run — would run in one transaction:"));
    statements.forEach((s) => console.log(`  ${c.cmd(s)}`));
    return;
  }
  psql(namespace, `begin; ${statements.join(" ")} commit;`, true);
  console.log(c.ok("written"));
  printStatus(readPlugins(namespace, providerId));
}

function statesFor(scenario, pluginCount) {
  if (scenario.states.length > pluginCount) {
    fail(`scenario ${scenario.key} needs ${scenario.states.length} connected billing profiles; this provider has ${pluginCount}`, 1);
  }
  const single = scenario.states.length === 1;
  return Array.from({ length: pluginCount }, (_, i) => scenario.states[i] ?? (single ? "-" : scenario.rest || "active"));
}

function printMenu() {
  for (const s of SCENARIOS) {
    if (s.group) console.log(`\n${c.header(s.group)}`);
    else console.log(`  ${c.cmd(s.key.padEnd(11))} ${s.states.join(" / ").padEnd(28)} ${s.label}`);
  }
  console.log(`\n  ${c.cmd("set …".padEnd(11))} any mix, e.g. ${c.faint("set active paused disabled")} ("-" leaves a profile alone)`);
  console.log(`  ${c.cmd("status".padEnd(11))} re-read the plugins        ${c.cmd("q")} quit`);
}

function run(ctx, words) {
  const plugins = readPlugins(ctx.namespace, ctx.providerId);
  if (!plugins.length) fail(`provider ${ctx.providerId} has no e-invoicing plugin in ${ctx.namespace}; set one up in the app first`, 1);
  const [first, ...rest] = words;
  if (first === "status") return printStatus(plugins);
  if (first === "set") return apply(ctx, plugins, rest, "multi-bp set");
  const scenario = byKey.get(String(first).toLowerCase());
  if (!scenario) return console.log(c.bad(`unknown scenario: ${first}`));
  apply(ctx, plugins, statesFor(scenario, plugins.length), `multi-bp case ${scenario.key}`);
  console.log(`${c.faint("expect:")} ${scenario.expect}`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tty = process.stdin.isTTY && process.stdout.isTTY;
  const rl = tty ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  let [providerId, ...words] = opts.rest;

  if (!providerId) {
    if (!rl) fail("PROVIDER_ID is required off a terminal (see --help)", 2);
    providerId = (await rl.question("Provider id: ")).trim();
  }
  if (!/^\d+$/.test(providerId)) fail(`provider id must be a number, got ${JSON.stringify(providerId)}`, 2);

  const readOnly = words[0] === "status";
  let dryRun = opts.dryRun;
  if (dryRun === null && !readOnly) {
    dryRun = rl ? !/^y(es)?$/i.test((await rl.question(`Write to ${opts.namespace}? Anything but "yes" is a dry run: `)).trim()) : true;
  }
  const ctx = { namespace: opts.namespace, providerId, dryRun };
  console.log(c.warn(`\nSTAGING ${opts.namespace} · provider ${providerId} · ${readOnly ? "READ ONLY" : dryRun ? "DRY RUN" : "WRITING"}`));

  if (words.length) {
    run(ctx, words);
  } else {
    if (!rl) fail("a SCENARIO is required off a terminal (see --help)", 2);
    printStatus(readPlugins(ctx.namespace, providerId));
    for (;;) {
      printMenu();
      const answer = (await rl.question("\nScenario: ")).trim();
      if (!answer) continue;
      if (/^(q|quit|exit)$/i.test(answer)) break;
      run(ctx, answer.split(/\s+/));
    }
  }
  rl?.close();
}

main().catch((error) => fail(error.message, 1));
