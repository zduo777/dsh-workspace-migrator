#!/usr/bin/env node
/**
 * Offline maintenance CLI for @qingchen/dsh-workspace-migrator.
 *
 * DSH must be fully quit before apply or rollback. The CLI uses only Node
 * built-ins and the plugin's own core so it can run without the Host.
 */
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { detectHarnessHome } from '../core/paths.js'
import { createPlan, defaultBackupDir, defaultDataDir, writePlanFile } from '../core/plan.js'
import { applyPlanFile, cleanupTransaction, listTransactions, rollbackTransaction } from '../core/apply.js'
import { verifyHome } from '../core/verify.js'

const CLI_PATH = fileURLToPath(import.meta.url)

function usage() {
  console.log(`dsh-workspace-migrator ${cliVersionLabel()}

Commands:
  plan        --workspace <id> --to <absolute-dir> [--home <path>] [--data-dir <path>] [--backup-dir <path>]
  apply       --plan <plan.json> --yes-i-quit-dsh
  verify      [--home <path>] [--json]
  rollback    --transaction <dir> --yes-i-quit-dsh
  cleanup     --transaction <dir> --yes
  transactions [--backup-dir <path>] [--home <path>]

Safety:
  * The plugin page only performs read-only preflight and creates plans.
  * apply and rollback require DSH to be fully quit; the command also checks
    DSH Desktop profile lock files when present.
  * cleanup permanently removes a transaction backup after you have verified
    the migration.`)
}

function cliVersionLabel() {
  return '(plugin core)'
}

function parse(argv) {
  const [command, ...rest] = argv
  const options = {}
  const flags = new Set()
  for (let index = 0; index < rest.length; index += 1) {
    const part = rest[index]
    if (!part.startsWith('--')) throw new Error(`unexpected argument: ${part}`)
    const name = part.slice(2)
    const next = rest[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      options[name] = next
      index += 1
    } else {
      flags.add(name)
      options[name] = true
    }
  }
  return { command, options, flags }
}

function yes(options, name) {
  return options[name] === true
}

function outputPlanSummary(plan) {
  console.log(`plan:       ${plan.id}`)
  console.log(`workspace:  ${plan.workspace?.title ?? '?'} (${plan.workspace?.id ?? '?'})`)
  console.log(`from:       ${plan.workspace?.pathBefore ?? '?'}`)
  console.log(`to:         ${plan.target?.path ?? '?'}`)
  if (plan.summary) {
    console.log(`sessions:   ${plan.summary.sessions} (${plan.summary.unlisted} unlisted, ${plan.summary.subagents} subagents, ${plan.summary.shells} shells)`)
    console.log(`caches:     ${plan.summary.cacheUpdates} to update / ${plan.selection?.cacheCount ?? 0} present`)
    console.log(`staging:    ${plan.summary.stagingBytes} bytes`)
  }
  for (const blocker of plan.blockers ?? []) console.log(`BLOCKER ${blocker.code}: ${blocker.message}`)
  for (const warning of plan.warnings ?? []) console.log(`WARN    ${warning.code}: ${warning.message}`)
  console.log(`result:     ${plan.ok ? 'READY' : 'BLOCKED'}`)
  console.log(`plan file:  ${plan.planFile}`)
}

function commandForApply(planFile) {
  return `node ${quote(CLI_PATH)} apply --plan ${quote(planFile)} --yes-i-quit-dsh`
}

function quote(value) {
  return `"${String(value).replaceAll('"', '\\"')}"`
}

function exitForError(error) {
  console.error(`error: ${error?.message ?? error}`)
  if (process.env.DSH_MIGRATOR_DEBUG === '1' && error?.stack) console.error(error.stack)
  process.exitCode = 1
}

async function main() {
  const { command, options, flags } = parse(process.argv.slice(2))
  if (command === undefined || command === '--help' || command === 'help' || flags.has('help')) {
    usage()
    return
  }
  if (command === 'plan') {
    if (typeof options.workspace !== 'string' || typeof options.to !== 'string') {
      throw new Error('plan 需要 --workspace <id> 和 --to <绝对目录>')
    }
    const home = detectHarnessHome(options.home)
    const plan = await createPlan({
      home,
      workspaceId: options.workspace,
      targetPath: options.to,
      dataDir: typeof options['data-dir'] === 'string' ? options['data-dir'] : defaultDataDir(home),
      backupDir: typeof options['backup-dir'] === 'string' ? options['backup-dir'] : defaultBackupDir(home),
    })
    await writePlanFile(plan)
    outputPlanSummary(plan)
    if (plan.ok) {
      console.log('')
      console.log('Quit DSH completely, then run:')
      console.log(commandForApply(plan.planFile))
    }
    if (!plan.ok) process.exitCode = 2
    return
  }
  if (command === 'apply') {
    if (typeof options.plan !== 'string') throw new Error('apply 需要 --plan <plan.json>')
    if (!yes(options, 'yes-i-quit-dsh')) throw new Error('apply 需要 --yes-i-quit-dsh；请先完全退出 DSH')
    const result = await applyPlanFile({ planPath: options.plan, confirmation: true })
    console.log(`migration committed: ${result.txnDir}`)
    console.log(`verification: ${JSON.stringify(result.verification)}`)
    console.log('')
    console.log('Restart DSH and verify the workspace in the migrator page. Keep the transaction backup until you are satisfied.')
    console.log(`Rollback: node ${quote(CLI_PATH)} rollback --transaction ${quote(result.txnDir)} --yes-i-quit-dsh`)
    console.log(`Cleanup:  node ${quote(CLI_PATH)} cleanup --transaction ${quote(result.txnDir)} --yes`)
    return
  }
  if (command === 'verify') {
    const home = detectHarnessHome(options.home)
    const result = await verifyHome(home)
    if (flags.has('json')) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`home: ${home}`)
      console.log(`ok: ${result.ok}`)
      console.log(`summary: ${JSON.stringify(result.summary)}`)
      for (const entry of result.errors ?? []) console.log(`ERROR ${entry.code}: ${entry.message}`)
      for (const entry of result.warnings ?? []) console.log(`WARN  ${entry.code}: ${entry.message}`)
    }
    if (!result.ok) process.exitCode = 1
    return
  }
  if (command === 'rollback') {
    if (typeof options.transaction !== 'string') throw new Error('rollback 需要 --transaction <dir>')
    if (!yes(options, 'yes-i-quit-dsh')) throw new Error('rollback 需要 --yes-i-quit-dsh；请先完全退出 DSH')
    const result = await rollbackTransaction({ txnDir: options.transaction, confirmation: true })
    if (result.already) console.log('already rolled back')
    else console.log(`rolled back: ${resolve(options.transaction)}`)
    return
  }
  if (command === 'cleanup') {
    if (typeof options.transaction !== 'string') throw new Error('cleanup 需要 --transaction <dir>')
    if (!yes(options, 'yes')) throw new Error('cleanup 需要 --yes；这会删除备份')
    const result = await cleanupTransaction({ txnDir: options.transaction, yes: true })
    console.log(`removed: ${result.removed}`)
    return
  }
  if (command === 'transactions') {
    const home = detectHarnessHome(options.home)
    const backupDir = typeof options['backup-dir'] === 'string' ? options['backup-dir'] : defaultBackupDir(home)
    const items = await listTransactions(backupDir)
    if (items.length === 0) console.log('no transactions')
    for (const item of items) {
      console.log(`${item.status.padEnd(18)} ${item.planId}  ${item.txnDir}`)
    }
    return
  }
  throw new Error(`unknown command: ${command}`)
}

main().catch(exitForError)
