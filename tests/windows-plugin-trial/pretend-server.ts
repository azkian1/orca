import { createServer, type IncomingMessage } from 'node:http'

export const TOKEN = 'pretend-token-4711'
export type Room = { id: string; name: string; direct: boolean }
export type Post = {
  id: string
  room: string
  from: string
  text: string
  answers?: string
  time: number
  file?: { name: string; bytes: Buffer }
  isGone?: true
}

/** A chat app that exists only while this test runs, and only on this computer. */
export async function startPretendServer() {
  const rooms = new Map<string, Room>()
  const posts: Post[] = []
  const events: (Record<string, unknown> & { time: number })[] = []
  const files = new Map<string, Buffer>()
  const waiting = new Set<() => void>()
  let last = 0
  let listeners = 0
  const time = () => (last = Math.max(last + 1, Date.now()))
  const read = async (request: IncomingMessage) => {
    const parts: Buffer[] = []
    for await (const part of request) {
      parts.push(part)
    }
    return Buffer.concat(parts)
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://x')
    const say = (body: unknown, status = 200) => {
      response.statusCode = status
      response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      return say({}, 401)
    }
    const [, what, id = ''] = url.pathname.split('/')
    if (what === 'me') {
      return say({ id: 'scout', name: 'Scout' })
    }
    if (what === 'files') {
      return say(files.get(id))
    }
    if (what === 'events') {
      const since = Number(url.searchParams.get('since'))
      const news = () => events.filter((event) => event.time > since)
      listeners += 1
      let isOver = false
      response.on('close', () => {
        listeners -= 1
        isOver = true
      })
      while (news().length === 0 && !isOver) {
        await new Promise<void>((resolve) => {
          const go = () => {
            waiting.delete(go)
            resolve()
          }
          waiting.add(go)
          setTimeout(go, 1_000)
        })
      }
      return say(news())
    }
    const body = await read(request)
    if (request.method === 'POST') {
      const name = url.searchParams.get('file')
      const post: Post = {
        id: `p${posts.length + 1}`,
        room: url.searchParams.get('room')!,
        from: 'scout',
        text: name ? '' : body.toString(),
        answers: url.searchParams.get('answers') || undefined,
        time: time(),
        ...(name ? { file: { name, bytes: body } } : {})
      }
      posts.push(post)
      return say({ id: post.id, time: post.time })
    }
    const post = posts.find((each) => each.id === id)!
    if (request.method === 'DELETE') {
      post.isGone = true
    } else {
      post.text = body.toString()
    }
    say({})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const tell = (event: Record<string, unknown>) => {
    events.push({ ...event, time: time() })
    waiting.forEach((go) => go())
  }
  const at = server.address()
  return {
    address: `http://127.0.0.1:${typeof at === 'object' ? at?.port : ''}`,
    posts,
    room: (id: string, direct = true) => void rooms.set(id, { id, name: id, direct }),
    join: (id: string) => {
      const room = { ...rooms.get(id)!, direct: false }
      rooms.set(id, room)
      tell({ joined: room, room })
    },
    write: (
      from: string,
      room: string,
      text: string,
      more: { answers?: string; file?: { name: string; bytes: string } } = {}
    ) => {
      const id = `w${events.length + 1}`
      const { answers, file } = more
      if (file) {
        files.set(id, Buffer.from(file.bytes))
      }
      const sender = { id: from, name: from }
      const sent = file && [{ id, name: file.name }]
      tell({ id, room: rooms.get(room), from: sender, text, answers, files: sent })
      return id
    },
    listeners: () => listeners,
    close: () => server.close()
  }
}
