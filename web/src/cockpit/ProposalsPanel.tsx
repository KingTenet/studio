import { FlaskConical, LoaderCircle, RefreshCw, Send } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useControls } from '@/components/controls/ControlsProvider'
import { useTip } from '@/components/controls/Tip'
import { Button } from '@/components/ui/button'
import { getProposals, sendProposal, sendToSession, setMode, tryProposal } from '@/lib/api'
import { openChat } from '@/lib/artifacts'
import type { App, Copy, Proposal } from '@/lib/types'

const Link = ({ href, children }: { href: string; children: React.ReactNode }) => (
  <a className="underline underline-offset-2 hover:text-foreground" href={href} target="_blank" rel="noreferrer">
    {children}
  </a>
)

/** In a copy of someone's app: Send to <owner>, for the versions kept since the last send, and the pull request sent. */
const SendBack = ({ copy }: { copy: Copy }) => {
  const tip = useTip()
  const { confirm, refresh } = useControls()
  const [sending, setSending] = useState(false)
  const [message, setMessage] = useState('')
  const owner = copy.owner ?? 'its owner'
  if (!copy.repo) return <p className="text-xs text-muted-foreground">This is a copy of {copy.upstream}, which isn't on GitHub, so what you keep can't be sent back.</p>

  const send = async () => {
    const what = copy.unsent.map((version) => `${version.tag} "${version.name}"`).join(', ')
    const ok = await confirm(
      `Send ${what} to ${owner}?\n${copy.sent ? `Your proposal #${copy.sent.number} is updated with it, if ${owner} hasn't closed it yet.` : `${owner} gets a pull request on GitHub, to try in their studio and keep or not.`} Only the code you kept goes: not your data, and not a feature you're still building.`
    )
    if (!ok) return
    setSending(true)
    const sent = await sendProposal()
    setSending(false)
    setMessage('error' in sent ? sent.error : `${sent.updated ? 'Updated' : 'Sent as'} #${sent.number}.`)
    await refresh()
  }

  return (
    <div className="grid gap-1.5 border-t pt-2.5">
      <p className="text-xs text-muted-foreground">
        A copy of {copy.repo}.{' '}
        {copy.sent && (
          <>
            You sent it as <Link href={copy.sent.url}>proposal #{copy.sent.number}</Link>.{' '}
          </>
        )}
        {copy.unsent.length === 0 && (copy.sent ? 'Keep more, and you can send that too.' : `Keep a feature, then send it to ${owner} from here.`)}
      </p>
      {copy.unsent.length > 0 && (
        <Button size="sm" variant="outline" className="justify-self-start" disabled={sending} title={tip(`Send ${copy.unsent.map((version) => version.tag).join(', ')} to ${owner} as a pull request on GitHub`)} onClick={() => void send()}>
          {sending ? <LoaderCircle className="animate-spin" /> : <Send />} {copy.sent ? 'Send again' : `Send to ${owner}`}
        </Button>
      )}
      {message && <p className="text-xs text-muted-foreground">{message}</p>}
    </div>
  )
}

/** Why a proposal can't be tried just now, or '' when it can. */
const tryBlockedBy = (w: App) => {
  const chat = w.agents.find((agent) => agent.tab !== 'Artifacts')
  if (chat?.status === 'working') return 'Claude is working…'
  if (chat?.status === 'blocked') return 'Claude is waiting on a question'
  if (w.feature) return `Keep or discard "${w.feature.name}" first`
  if (w.preview) return 'Go back to the latest version first'
  return ''
}

/**
 * In the owner's app: the pull requests sent from copies of it, each with Try it, which opens it as a feature. When its changes
 * clash with the app's, the chat switches to Build and Claude is asked to resolve them.
 */
const Proposals = ({ w }: { w: App }) => {
  const tip = useTip()
  const { confirm, refresh } = useControls()
  const [answer, setAnswer] = useState<{ proposals: Proposal[] } | { error: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [trying, setTrying] = useState<number | null>(null)
  const [message, setMessage] = useState('')
  const load = useCallback(async (fresh: boolean) => {
    setLoading(true)
    setAnswer(await getProposals(fresh))
    setLoading(false)
  }, [])
  useEffect(() => {
    void getProposals(false).then(setAnswer)
  }, [])
  const why = tryBlockedBy(w)
  const tried = w.feature?.proposal?.number

  const tryIt = async (proposal: Proposal) => {
    const latest = w.versions.at(-1)?.tag ?? 'your latest version'
    const ok = await confirm(
      `Try "${proposal.title}" from @${proposal.author}?\nIt opens as a feature on ${latest}, with your data. Keep it, and it's your next version; discard it, and nothing changes. Either way, the proposal is closed with a note saying which.`
    )
    if (!ok) return
    setTrying(proposal.number)
    const done = await tryProposal(proposal.number)
    setTrying(null)
    if ('error' in done) return setMessage(done.error)
    setMessage('')
    if (done.message) {
      const chat = w.agents.find((agent) => agent.tab !== 'Artifacts')
      const moved = await setMode('build')
      const failed = 'error' in moved ? moved.error : chat ? await sendToSession({ paneId: chat.paneId, text: done.message }) : "Claude isn't running"
      if (failed) setMessage(`Its changes clash with yours in ${done.conflicts.join(', ')}. ${failed}: ask Claude, in Build, to resolve them.`)
    }
    openChat()
    await refresh()
    await load(true)
  }

  const proposals = answer && 'proposals' in answer ? answer.proposals : []
  return (
    <div className="grid gap-1.5 border-t pt-2.5">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">Proposals</span>
        <Button size="icon-xs" variant="ghost" className="ml-auto text-muted-foreground" aria-label="Look for new proposals" title={tip('Look for proposals sent since')} disabled={loading} onClick={() => void load(true)}>
          <RefreshCw className={loading ? 'animate-spin' : ''} />
        </Button>
      </div>
      {answer && 'error' in answer && <p className="text-xs text-muted-foreground">{answer.error}</p>}
      {answer && 'proposals' in answer && proposals.length === 0 && <p className="text-xs text-muted-foreground">Nobody has sent you changes yet. When someone with a copy of your app sends some, they show here.</p>}
      {proposals.length > 0 && (
        <ul className="-mx-1.5 grid [&>li+li]:border-t">
          {proposals.map((proposal) => (
            <li key={proposal.number} className="grid gap-1 px-1.5 py-2">
              <span className="text-sm [overflow-wrap:anywhere]">{proposal.title}</span>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>
                  from @{proposal.author} · <Link href={proposal.url}>#{proposal.number}</Link>
                </span>
                {tried === proposal.number ? (
                  <span className="ml-auto">Being tried</span>
                ) : (
                  <Button size="xs" variant="ghost" className="ml-auto text-muted-foreground" disabled={Boolean(why) || trying !== null} title={tip(why || 'Open it as a feature on your latest version and your data, to keep or discard')} onClick={() => void tryIt(proposal)}>
                    {trying === proposal.number ? <LoaderCircle className="animate-spin" /> : <FlaskConical />} Try it
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {message && <p className="text-xs text-muted-foreground">{message}</p>}
    </div>
  )
}

/** Under the versions: Send to <owner> in a copy of someone's app, or the proposals sent from copies of yours. */
export const ProposalsPanel = ({ w }: { w: App | null }) => {
  if (!w) return null
  return w.copy ? <SendBack copy={w.copy} /> : <Proposals w={w} />
}
