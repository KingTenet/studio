export type AgentStatus = 'blocked' | 'working' | 'done' | 'idle' | 'unknown'

export type Agent = {
  paneId: string
  tabId: string
  tab: string
  status: AgentStatus
  commands: string[]
  sessionId: string
  title: string | null
  /** When the session last wrote to its transcript. */
  active?: string | null
}

/** A stopped session the cockpit offers to resume; `by` is who stopped it (null in entries logged before that was recorded). */
export type PausedSession = { sessionId: string; ts: string; how: string; by: 'reaper' | 'you' | null; paneId: string; tabId: string; title: string | null; active?: string | null }

/** A herdr tab a button started: its state is `idle`, `running` or `claude-<status>` (tabState in studio-server.js). */
export type ButtonTab = { tabId: string; state: string }

/** A commit on develop made after a Build turn that changed files (feature.js). */
export type Checkpoint = {
  sha: string
  /** The reply's `Checkpoint:` line, else its first sentence. */
  label: string
  /** What the user asked for in that turn. */
  prompt: string
  at: string
}

/** A pull request sent from a copy of the app (proposal.js), as a feature tried from it notes it. */
export type ProposalRef = { number: number; url: string; author: string; title: string; repo: string }

/**
 * The feature being built: develop, from main at `base`, with a checkpoint per Build turn that changed files; `proposal` when it
 * is a pull request being tried (closed when it is kept or discarded).
 */
export type Feature = { name: string; startedAt: string; base: string; checkpoints: Checkpoint[]; proposal?: ProposalRef }

/** An open pull request sent from a copy of the app, for the owner to try. */
export type Proposal = { number: number; title: string; author: string; url: string; branch: string; body: string }

/**
 * In a copy of someone's app (studio clone): its source on GitHub (`repo`, owner/repo, or null when it isn't on GitHub and can't
 * be sent to), the versions kept since the last send (or since cloning) and the pull request last sent.
 */
export type Copy = {
  upstream: string
  repo: string | null
  owner: string | null
  unsent: { tag: string; name: string }[]
  sent: { number: number; url: string; branch: string; head: string; at: string } | null
}

/** After going back to a checkpoint, until the next message: the one gone back to and the later checkpoints' labels, which Bring them back restores. */
export type WentBack = { to: { sha: string; label: string }; discarded: string[] }

/**
 * A version kept: main at its annotated tag `tag` (v1, v2…), named after the feature it added (or "restore vN"), with the
 * Claude sessions it was built in (none for the template's versions or a restore).
 */
export type Version = { tag: string; name: string; sha: string; at: string; sessions: string[] }

/**
 * The chat's modes: Ask (an answer) and Plan (a plan, as an artifact) read and run but never change the app's files; Build
 * changes them, in a feature, with a checkpoint per turn.
 */
export type Mode = 'ask' | 'plan' | 'build'

/** An old version being previewed in the app pane; `packagesDiffer` when it needs other packages than are installed. */
export type Preview = { tag: string; name: string; at: string; packagesDiffer: boolean }

/** How one of the tests Keep is gated on went (`npm test`, `npm run typecheck`): the last of its output. */
export type GateResult = { name: string; ok: boolean; output: string }

/** Keep's first step: the tests, the version it would become and the summary for FEATURES.md (the checkpoints' labels when `summaryFallback`). */
export type FeatureCheck = { ok: boolean; results: GateResult[]; version: string; summary: string; summaryFallback: boolean }

/** The app being built, its Claude sessions and what its buttons started, as /_env/api/state reports them. */
export type App = {
  /** Its folder. */
  dir: string
  name: string
  /** Where its dev server answers, e.g. http://localhost:4001. */
  url: string
  /** Whether its dev server is up. */
  running: boolean
  /** Whether its dev server has crashed: it isn't up, and its log (data/logs/dev.log) ends with an error. */
  crashed: boolean
  /** When the reaper started the chat's Claude again after it died, for 10 minutes after; else null. */
  reconnected: { at: string; paneId: string } | null
  /** Whether a job is running for it on the server. */
  busy: boolean
  tabs: Record<string, ButtonTab>
  agents: Agent[]
  paused: PausedSession[]
  /** The feature being built, or null when none is open. */
  feature: Feature | null
  /** Branches whose last push failed, tried again with the next commit. */
  unpushed: string[]
  /** Why the last checkpoint wasn't saved: its changes held values from .env (`leaks` names the files and keys, never the values). */
  refused: { at: string; leaks: string } | null
  /** What going back to a checkpoint dropped, while it can still be brought back; else null. */
  wentBack: WentBack | null
  /** The versions kept so far, oldest first. */
  versions: Version[]
  /** When the app is a copy of someone else's: where it came from and what can be sent back; null for an app of your own. */
  copy: Copy | null
  /** The old version being previewed, or null when the app is at the latest. */
  preview: Preview | null
  /** The chat's switch: what the next message may do. */
  mode: Mode
}

export type ControlState = {
  app: App
  /** Settings shared by every page. */
  prefs?: { tooltips: boolean; ui?: Record<string, unknown> }
}

export type SessionMessage = {
  kind: 'you' | 'claude' | 'tool' | 'note' | 'queue'
  text: string
  detail?: string
  /** A message you sent while Claude was working, held in Claude Code's queue. */
  queued?: boolean
  /** For a queue event: what happened to a queued item (resolveQueue pairs them up). */
  op?: 'enqueue' | 'absorbed' | 'removed' | 'dequeue' | 'popAll'
}

export type SessionPrompt = {
  question: string
  /**
   * `checked` is set on a multi-select question's options, whose number key ticks or unticks them.
   * `free` marks a question's text field ("Type something."), with what has been typed into it in `typed`.
   */
  options: { key: string; label: string; checked?: boolean; free?: boolean; typed?: string }[]
  /** The option the ❯ is on. */
  focused: string | null
  /** A multi-select question's button: Next, or Submit on the last question. */
  submit?: string
}

export type SessionView = {
  sessionId: string | null
  status: AgentStatus
  offset: number
  reset: boolean
  messages: SessionMessage[]
  input: string
  prompt: SessionPrompt | null
  /** Claude Code's own line saying a usage limit was hit (`You've hit your session limit · resets 3:45pm`), while it shows. */
  limit: string | null
  screen?: string
}

export type ArtifactVersion = { ts: string; sessionId: string; version: number; snapshot: string | null; description: string | null }

/** Claude's answer about one element of an artifact, shown beside it in the preview of the version it was made on. */
export type ArtifactNote = { nid: string; selector: string; text: string; version: number; at: string }

/** One artifact made for the app, as artifacts.js describes it. */
export type ArtifactInfo = {
  id: string
  url: string
  name: string
  title: string | null
  description: string | null
  versions: ArtifactVersion[]
  sessions: string[]
  latest: ArtifactVersion
  /** The id of the artifact that replaced this one in a consolidation. */
  supersededBy: string | null
  /** For a plan page (its studio-plan meta): the feature it is for. */
  plan?: string | null
  /** Its local copy's file, when there is one. */
  page?: string | null
}

export type ArtifactsView = {
  worktree: string
  artifacts: ArtifactInfo[]
  publishes: number
  /** The index Claude last wrote, or null before the first one. */
  index: { builtAt: string; publishes: number; url: string | null; newSince: number } | null
}
