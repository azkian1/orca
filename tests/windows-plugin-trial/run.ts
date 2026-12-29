import {
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@stablyai/playwright-test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getE2ECompletedOnboardingProfile } from '../e2e/desktop/electron-fixtures/e2e-completed-onboarding-profile'
import { createElectronHomeIsolation } from '../e2e/desktop/electron-fixtures/electron-home-isolation'
import { getOrcaElectronLaunchArgs } from '../e2e/desktop/electron-fixtures/electron-launch-args'
import { startPretendServer, TOKEN, type Post } from './pretend-server'

const HERE = join(process.cwd(), 'tests', 'windows-plugin-trial')
const IS_WINDOWS = process.platform === 'win32'
// A blank and a letter beyond ASCII, as in the names of real people.
const root = mkdtempSync(join(tmpdir(), 'orca trial ü '))
const userData = join(root, 'data')
const plugin = join(root, 'plugins', 'trial chat')
const bin = join(root, 'bin')
for (const folder of [userData, bin]) {
  mkdirSync(folder, { recursive: true })
}
cpSync(join(HERE, 'plugin'), plugin, { recursive: true })
if (IS_WINDOWS) {
  // As an editor on Windows saves it.
  for (const name of ['orca-plugin.json', 'main.ts']) {
    const text = readFileSync(join(plugin, name), 'utf8').replaceAll('\r\n', '\n')
    writeFileSync(join(plugin, name), text.replaceAll('\n', '\r\n'))
  }
}
const agent = join(bin, IS_WINDOWS ? 'claude.cmd' : 'claude')
const script = join(HERE, 'pretend-agent.cjs')
writeFileSync(
  agent,
  IS_WINDOWS
    ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`
)
chmodSync(agent, 0o755)
const finished = getE2ECompletedOnboardingProfile()
const profile = {
  ...finished,
  settings: {
    ...finished.settings,
    pluginSystemEnabled: true,
    agentCmdOverrides: { claude: `"${agent}"` }
  }
}
writeFileSync(join(userData, 'orca-data.json'), JSON.stringify(profile))

const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/TOKEN|SECRET|KEY|PASSWORD|ANTHROPIC|ORCA_|^GITHUB|^ACTIONS/i.test(key)
  )
)
const { env } = createElectronHomeIsolation({
  // Elsewhere only the system's own folders, so that no real agent of the computer is found.
  inheritedEnv: {
    ...inherited,
    [pathKey]: IS_WINDOWS
      ? `${bin};${process.env[pathKey]}`
      : `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`
  },
  launchEnv: {
    NODE_ENV: 'development',
    ORCA_E2E_HEADLESS: '1',
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_E2E_RUNTIME_WS_PORT: '0'
  },
  extraEnv: {},
  userDataDir: userData
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function until<T>(
  what: string,
  look: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  ms = IS_WINDOWS ? 45_000 : 15_000
): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) {
    const found = await look()
    if (found) {
      return found
    }
  }
  throw new Error(`waited ${ms} ms for ${what}`)
}
const same = (is: unknown, wanted: unknown) => {
  if (JSON.stringify(is) !== JSON.stringify(wanted)) {
    throw new Error(`is ${JSON.stringify(is)}, not ${JSON.stringify(wanted)}`)
  }
}

let app: ElectronApplication
let page: Page
let log = ''
async function start(): Promise<void> {
  const args = getOrcaElectronLaunchArgs(join(process.cwd(), 'out', 'main', 'index.js'), false)
  app = await electron.launch({
    args: ['--disable-breakpad', '--disable-crash-reporter', ...args],
    env
  })
  for (const stream of [app.process().stdout, app.process().stderr]) {
    stream?.on('data', (text: Buffer) => (log += text.toString()))
  }
  page = await app.firstWindow({ timeout: 90_000 })
  await page.waitForLoadState('domcontentloaded')
}
type Said = {
  bot?: { id: string }
  value?: { accounts?: { state: string }[] }
}
const rpc = async (method: string, params: unknown): Promise<Said> => {
  const call = JSON.stringify({ method, params })
  return page.evaluate<Said>(
    `window.api.runtime.call(${call}).then((said) => (said.ok ? said.result : said))`
  )
}
const cli = (...args: string[]) => {
  const said = spawnSync(
    process.execPath,
    [join(process.cwd(), 'out', 'cli', 'index.js'), ...args],
    {
      env: { ...env, ORCA_USER_DATA_PATH: userData },
      encoding: 'utf8',
      timeout: 60_000
    }
  )
  return { code: said.status, text: `${said.stdout}${said.stderr}` }
}
const accounts = async () => (await rpc('bots.plugin.state', null)).value?.accounts ?? []

let failed = 0
const OVER = Date.now() + 12 * 60_000
async function check(what: string, run: () => Promise<unknown>): Promise<void> {
  const since = Date.now()
  if (since > OVER) {
    failed += 1
    return console.log(`FAIL  ${what}: not begun, the time is over`)
  }
  try {
    await run()
    console.log(`ok    ${what} (${Date.now() - since} ms)`)
  } catch (error) {
    failed += 1
    console.log(`FAIL  ${what}: ${String(error).slice(0, 900)}`)
  }
}

const server = await startPretendServer()
const postsIn = (room: string) => server.posts.filter((post) => post.room === room && !post.isGone)
/** The next post in a room that says this, counted from now on. */
const next = (room: string) => {
  const before = server.posts.length
  return (what: RegExp, ms?: number): Promise<Post> =>
    until(
      `${what} in ${room}`,
      () => server.posts.slice(before).find((post) => post.room === room && what.test(post.text)),
      ms
    )
}

await check('types and validate, without Orca', async () => {
  const types = cli('plugin', 'types', plugin)
  if (!existsSync(join(plugin, '.orca', 'types', 'orca-chat', 'index.d.ts'))) {
    throw new Error(types.text)
  }
  const valid = cli('plugin', 'validate', plugin)
  if (valid.code !== 0) {
    throw new Error(valid.text)
  }
})
await check('Orca starts without a window on the screen', async () => {
  await start()
  same(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((it) => it.isVisible())
    ),
    [false]
  )
})
await check('dev load, after it asked for the approval', async () => {
  const first = cli('plugin', 'dev', 'load', plugin)
  const print = /ap1-[0-9a-f]+/.exec(first.text)?.[0]
  if (first.code === 0 || !print) {
    throw new Error(`it did not ask: ${first.text}`)
  }
  const second = cli('plugin', 'dev', 'load', plugin, '--approve', print)
  if (second.code !== 0) {
    throw new Error(second.text)
  }
})
let bot = ''
await check('connect, and the pair code makes the owner', async () => {
  const { bot: made } = await rpc('bots.create', { name: 'Scout', agent: 'claude' })
  bot = made?.id ?? ''
  const login = { server: server.address, token: TOKEN }
  const said = await until('the plugin', async () => {
    const tried = await rpc('bots.plugin.connect', {
      botId: bot,
      pluginKey: 'example.trial-chat',
      app: 'trial-chat',
      login
    })
    return tried?.value?.code ? tried.value : ((log += `\nconnect: ${JSON.stringify(tried)}`), null)
  })
  server.room('maya')
  const hears = next('maya')
  server.write('maya', 'maya', said.code)
  await hears(/^Hi maya/)
})
await check('a message and its answer', async () => {
  const hears = next('maya')
  server.write('maya', 'maya', 'do say forty-two')
  await hears(/^forty-two$/)
  await until('the working post to go', () =>
    postsIn('maya').every(({ text }) => !text.includes('to stop.'))
  )
})
await check('a file in', async () => {
  const hears = next('maya')
  server.write('maya', 'maya', 'do read', {
    file: { name: 'note ü.txt', bytes: 'the colour is teal' }
  })
  await hears(/the colour is teal/)
})
await check('a file out', async () => {
  const path = join(root, 'greet ü.txt')
  writeFileSync(path, 'hello\r\n')
  const before = server.posts.length
  const hears = next('maya')
  server.write('maya', 'maya', `do send ${path}`)
  const said = await hears(/^sent$|failed/)
  same(said.text, 'sent')
  const file = await until(
    'the file',
    () => server.posts.slice(before).find((post) => post.file)?.file
  )
  same([file.name, file.bytes.toString()], ['greet ü.txt', 'hello\r\n'])
})
for (const [word, wanted, isThere] of [
  ['Deny', 'refused', false],
  ['1', 'allowed', true]
] as const) {
  await check(`a typed ${word}`, async () => {
    const path = join(root, `marker-${wanted}`)
    const hears = next('maya')
    server.write('maya', 'maya', `do touch ${path}`)
    const question = await hears(/1\. Allow/)
    server.write('maya', 'maya', word, { answers: question.id })
    await hears(new RegExp(`^${wanted}$`))
    same(existsSync(path), isThere)
  })
}
await check('a typed stop', async () => {
  const hears = next('maya')
  server.write('maya', 'maya', 'do wait')
  const post = await hears(/"stop" to stop\./)
  await wait(1_500)
  server.write('maya', 'maya', 'stop', { answers: post.id })
  await hears(/^Stopping/)
  await until('the working post to go', () => post.isGone)
})
await check('a direct chat that somebody joins closes', async () => {
  await app.evaluate(({ Notification }) => {
    const told: string[] = []
    Reflect.set(globalThis, 'told', told)
    Notification.prototype.show = function () {
      told.push(this.title)
    }
  })
  server.room('two')
  const hears = next('two')
  const path = join(root, 'marker-private')
  server.write('maya', 'two', `do touch ${path}`)
  const question = await hears(/1\. Allow/)
  server.join('two')
  await wait(1_000)
  const { length } = server.posts
  server.write('ben', 'two', '1', { answers: question.id })
  server.write('maya', 'two', '1', { answers: question.id })
  server.write('maya', 'two', '@Scout\ndo say hello')
  await wait(5_000)
  same([existsSync(path), server.posts.slice(length).map(({ text }) => text)], [false, []])
  const told: string[] = await app.evaluate(() => Reflect.get(globalThis, 'told'))
  console.log(`      told in Orca: ${JSON.stringify(told)}`)
  same(told.filter((title) => title === 'Scout stopped in a direct chat in Trial Chat').length, 1)
})
await check('the login is not readable on the disk', async () => {
  const saved = readFileSync(join(userData, 'chat-apps', 'accounts.enc'))
  same(
    [saved.includes(TOKEN), saved.includes(Buffer.from(TOKEN).toString('base64'))],
    [false, false]
  )
})
const goesOn = async (word: string) => {
  const before = server.posts.length
  server.write('maya', 'maya', `do say ${word}`)
  await start()
  await until('the account', async () => (await accounts())[0]?.state === 'connected')
  await until(word, () => server.posts.slice(before).some(({ text }) => text === word))
  await wait(3_000)
  same(server.posts.slice(before).filter(({ text }) => text === word).length, 1)
}
await check('quit, a message meanwhile, and start again', async () => {
  await app.close()
  await until('no listener', () => server.listeners() === 0)
  await goesOn('while-off')
})
await check('ended the hard way, and start again', async () => {
  app.process().kill('SIGKILL')
  await until('no listener', () => server.listeners() === 0)
  await wait(1_000)
  await goesOn('after-a-crash')
})
await check('unload ends the process of the plugin', async () => {
  const said = cli('plugin', 'dev', 'unload', plugin)
  if (said.code !== 0) {
    throw new Error(said.text)
  }
  await until('no listener', () => server.listeners() === 0)
  await wait(3_000)
  same(server.listeners(), 0)
})
await check('the folder of the plugin can be deleted', async () => {
  rmSync(plugin, { recursive: true })
})
await app!.close().catch(() => undefined)
server.close()
if (failed > 0) {
  console.log(`\n--- the end of Orca's log\n${log.slice(-6_000).replaceAll(TOKEN, 'TOKEN')}`)
}
console.log(failed === 0 ? 'everything works' : `${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
