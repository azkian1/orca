import type { OrcaWorkerApi } from 'orca/worker'

type Room = { id: string; name: string; direct: boolean }
type Event = {
  joined?: Room
  id: string
  room: Room
  from: { id: string; name: string }
  time: number
  text: string
  answers?: string
  files?: { id: string; name: string }[]
}
// Of Node; the types that Orca writes know only its own.
declare const process: {
  getBuiltinModule(name: 'node:fs/promises'): {
    readFile(path: string): Promise<Uint8Array<ArrayBuffer>>
    writeFile(path: string, bytes: Uint8Array): Promise<void>
  }
}
const files = process.getBuiltinModule('node:fs/promises')

export default function activate(orca: OrcaWorkerApi) {
  orca.chat.register('trial-chat', {
    async connect({ login, seen, chat, signal }) {
      const call = (path: string, over: AbortSignal, method = 'GET', body?: BodyInit) =>
        fetch(`${login.server}${path}`, {
          method,
          headers: { Authorization: `Bearer ${login.token}` },
          body,
          signal: over
        })
      const answer = await call('/me', signal)
      if (!answer.ok) {
        throw new Error('Trial Chat does not know this token.')
      }
      const me: { id: string; name: string } = await answer.json()
      const life = new AbortController()
      const listen = async () => {
        let since = Math.min(
          seen?.since ?? Date.now(),
          ...Object.values(seen?.chats ?? {}).map((last) => last?.sentAt ?? Infinity)
        )
        while (!life.signal.aborted) {
          const news = await call(`/events?since=${since}`, life.signal)
          const events: Event[] = await news.json()
          for (const event of events) {
            const { joined, room, from } = event
            const place = { id: room.id, name: room.name }
            if (joined) {
              await chat.chatChanged?.({ what: 'grown', chat: { ...place, kind: 'group' } })
            } else {
              const isNamed = event.text.includes(`@${me.name}`)
              await chat.received({
                id: event.id,
                chat: { ...place, kind: room.direct ? 'direct' : 'group' },
                sender: from,
                sentAt: event.time,
                text: event.text.replaceAll(`@${me.name}`, '').trim(),
                forwarded: [],
                addressed: room.direct || isNamed ? 'me' : 'nobody',
                replyTo: event.answers ? { id: event.answers } : undefined,
                files: event.files
              })
            }
            since = event.time
          }
        }
      }
      listen().catch(async () => {
        if (!life.signal.aborted) {
          await chat.status({ state: 'disconnected' })
        }
      })
      const done = async (said: Promise<Response>) =>
        (await said).ok
          ? { kind: 'done' as const }
          : { kind: 'never' as const, why: 'gone' as const }
      return {
        me,
        server: login.server,
        limits: { text: { max: 4000 }, files: { maxBytes: 1_000_000 } },
        async send(post, over) {
          const [file] = post.files ?? []
          const query = new URLSearchParams({ room: post.chat, answers: post.replyTo ?? '' })
          if (file) {
            query.set('file', file.name)
          }
          const body = file ? await files.readFile(file.path) : post.text
          const said = await call(`/messages?${query}`, over, 'POST', body)
          if (!said.ok) {
            return { kind: 'unknown' }
          }
          const sent: { id: string; time: number } = await said.json()
          return { kind: 'done', id: sent.id, sentAt: sent.time }
        },
        edit: (at, change, over) => done(call(`/messages/${at.message}`, over, 'PUT', change.text)),
        remove: (at, over) => done(call(`/messages/${at.message}`, over, 'DELETE')),
        async download(file, over) {
          const said = await call(`/files/${file.id}`, over)
          await files.writeFile(file.path, new Uint8Array(await said.arrayBuffer()))
          return { kind: 'done' }
        },
        async close() {
          life.abort()
        }
      }
    }
  })
}
