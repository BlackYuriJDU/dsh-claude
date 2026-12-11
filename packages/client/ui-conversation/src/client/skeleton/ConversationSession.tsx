/** Strict per-session header/body content inserted into the resident conversation layout. */

import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { KeyboardEvent } from 'react'
import clsx from 'clsx'
import type {
  ConversationSessionHeaderSlotProps, ConversationSessionSlotProps,
} from '../contract/slots.ts'
import type { ViewTab } from '../contract/views.ts'
import css from './ConversationRoot.module.css'

/** Full props composed from the strict session body contract. */
export type ConversationSessionProps = ConversationSessionSlotProps

/** Full props composed from the strict session header contract. */
export type ConversationSessionHeaderProps = ConversationSessionHeaderSlotProps

const DEFAULT_VIEW_ID = 'chat'

/** The composer editor that receives focus when the keyboard returns to Chat. */
const COMPOSER_FOCUS_SELECTOR = '[data-composer-card] textarea'

/** Element id of one view tab, unique per Session so two mounted Sessions never collide. */
function viewTabId(sessionId: string, viewId: string): string {
  return `${sessionId}-view-tab-${viewId}`
}

/** Element id of the Session's view panel, which the selected tab controls. */
function viewPanelId(sessionId: string): string {
  return `${sessionId}-view-panel`
}

/** True when the header shows view tabs: a non-Chat view is active and more than one view exists. */
function showsViewTabs(tabs: readonly ViewTab[], active: ViewTab | undefined): active is ViewTab {
  return active !== undefined && active.id !== DEFAULT_VIEW_ID && tabs.length >= 2
}

/** Resolve by id and keep stale persisted selections on the stable Chat fallback. */
function resolveActiveView(tabs: readonly ViewTab[], selectedId: string | null): ViewTab | undefined {
  const requestedId = selectedId ?? DEFAULT_VIEW_ID
  return tabs.find(view => view.id === requestedId)
    ?? tabs.find(view => view.id === DEFAULT_VIEW_ID)
}

/** Header action entry id of the ui-jobs background-jobs list (the one action kept on Chat). */
const BACKGROUND_JOBS_ACTION = 'job-list'

/**
 * Renders the session header chrome above the resident conversation scrollport.
 * dshc hides the chrome while the Chat view is active (the conversation starts
 * straight at the transcript); any other active view, such as the Trajectory
 * view a tool row's inspect control opens, shows the view tabs so the user can
 * return to Chat.
 * @returns on Chat, the hidden header plus the floating background-jobs action;
 * otherwise the view tabs.
 */
export function ConversationSessionHeader({
  sessionId, useSession, useSessions, useStore, actions,
  renderSlot, views, open, t,
}: ConversationSessionHeaderProps) {
  // dshc: session log, PTC chip, and breadcrumbs stay removed. On Chat the
  // header collapses to the background-jobs action, which renders only while
  // the session has background work (Claude Code lists its background tasks
  // the same way); the view tabs return outside the Chat view.
  void useSession; void useSessions; void open; void t
  useSyncExternalStore(views.subscribe, views.version)
  const tabs = views.list()
  const active = resolveActiveView(tabs, useStore(s => s.view))
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  if (!showsViewTabs(tabs, active)) {
    return (
      <>
        <header className={clsx(css.header, css.headerHidden)} aria-hidden />
        <div className={css.chatActions}>
          <div className={css.chatActionsInner}>
            {renderSlot('conversation.session.header.actions', {}, { only: BACKGROUND_JOBS_ACTION })}
          </div>
        </div>
      </>
    )
  }
  // Arrow keys, Home, and End move focus across the tabs and select the
  // focused view (automatic activation, per the WAI-ARIA tabs pattern).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = tabs.findIndex((viewTab: ViewTab) => viewTab.id === active.id)
    let next: number
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % tabs.length; break
      case 'ArrowLeft': next = (index - 1 + tabs.length) % tabs.length; break
      case 'Home': next = 0; break
      case 'End': next = tabs.length - 1; break
      default: return
    }
    event.preventDefault()
    const target = tabs[next] as ViewTab
    actions.setView(target.id)
    if (target.id !== DEFAULT_VIEW_ID) {
      tabRefs.current.get(target.id)?.focus()
      return
    }
    // Chat renders no tabs, so the focused tab is about to unmount. Hand
    // focus to the composer once Chat has committed.
    const owner = event.currentTarget.ownerDocument
    requestAnimationFrame(() => {
      owner.querySelector<HTMLElement>(COMPOSER_FOCUS_SELECTOR)?.focus()
    })
  }
  return (
    <header className={css.header}>
      <div className={css.tabs} role="tablist" onKeyDown={onKeyDown}>
        {tabs.map(viewTab => (
          <button
            key={viewTab.id}
            ref={(node) => {
              if (node === null) tabRefs.current.delete(viewTab.id)
              else tabRefs.current.set(viewTab.id, node)
            }}
            id={viewTabId(sessionId, viewTab.id)}
            type="button"
            role="tab"
            aria-selected={viewTab.id === active.id}
            aria-controls={viewPanelId(sessionId)}
            tabIndex={viewTab.id === active.id ? 0 : -1}
            className={clsx(css.tab, viewTab.id === active.id && css.tabActive)}
            onClick={() => { actions.setView(viewTab.id) }}
          >
            {viewTab.label}
          </button>
        ))}
      </div>
    </header>
  )
}

/**
 * Renders the active Session view inside the resident scrollport and keeps
 * the input draft mirrored while blank Hero chrome is visible.
 * @param props - Strict Session input/store, view ledger, and render shares.
 * @returns the active view area, or null while the Session remains blank.
 */
export function ConversationSession({
  sessionId, useSession, useInput, inputActions, useStore, actions,
  renderSlot, views, bindDraftMirror, releaseSessionImages,
}: ConversationSessionProps) {
  useSyncExternalStore(views.subscribe, views.version)
  const tabs = views.list()
  const selectedId = useStore(s => s.view)
  const active = resolveActiveView(tabs, selectedId)
  const composerPhase = useSession(s => s.composerPhase)
  const blank = useSession(s => s.blank)
  const inputState = useInput(s => s)
  const storedDraft = useStore(s => s.draft)
  // `?? null`: persisted snapshots from before the inspect field rehydrate without it.
  const inspect = useStore(s => s.inspect ?? null)

  useEffect(() => {
    if (inputState.draft === '' && storedDraft !== '') inputActions.setDraft(storedDraft)
    const unmirror = bindDraftMirror(actions.setDraft)
    return () => { unmirror() }
    // Mount-only (deps pinned to inputActions): later store writes come from
    // the machine mirror, not this seed effect.
  }, [inputActions])

  useEffect(() => () => {
    releaseSessionImages(sessionId)
  }, [releaseSessionImages, sessionId])

  if (blank && composerPhase === 'blank') return null
  const tabbed = showsViewTabs(tabs, active)
  return (
    <div
      className={css.viewArea}
      {...tabbed
        ? { id: viewPanelId(sessionId), role: 'tabpanel', 'aria-labelledby': viewTabId(sessionId, active.id) }
        : {}}
    >
      {active !== undefined && renderSlot('conversation.view', {
        inspect,
        onInspectDone: () => { actions.setInspect(null) },
      }, { only: active.id })}
    </div>
  )
}
