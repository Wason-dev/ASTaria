import { FocusPages } from './FocusPages'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { collectionProgress, collectionRemaining, taskEntries } from '../domain/taskCollections'
import type { TaskEntry } from '../domain/taskCollections'
import { CollectionIcon, useTaskCollections } from '../ui/TaskCollectionDialog'
import type { Task, TaskStatus } from '../domain/task'
import type { useSpatialTasks } from '../spatial/useSpatialTasks'
import { agendaDate, deadlineLabel } from '../home/agenda'
import { GlassSamplingContext, MeasuredGlassSurface } from '../home/GlassSurface'
import { glassBlurFilter } from '../home/glassRendering'
import { WorkspaceHeading } from '../ui/WorkspaceHeading'
import type { Appearance, useAppearance } from './appearance'
import { recommendationReason, scheduleDisplay, scheduleStatusLabel, taskArea, taskGroups, taskSchedule } from './tasks'
import { useFocusTimer } from './useFocusTimer'
import { UpcomingDeadlines } from './UpcomingDeadlines'
import { buildWorkbenchBriefing, effectiveEstimate, planningEstimateLabel } from './briefing'
import type { ScheduledMinutes } from './briefing'
import { usePlanner } from '../planner/usePlanner'
import { freeTimeCompletionAction } from '../planner/completion'
import { localApi } from '../xixi/api'
import { notifyLocalDataChange } from '../stores/migration'
import { XixiBriefing } from './XixiBriefing'
import { CompletedTasks } from './CompletedTasks'
import { WorkbenchIcon as Icon } from './WorkbenchIcon'
import { XixiInput } from './XixiInput'
import { ChatAttachmentPicker, ChatAttachmentPreview } from '../xixi/ChatAttachmentPicker'
import { useChatAttachment } from '../xixi/useChatAttachment'
import { useChatImageDropTarget } from '../xixi/ChatImageDrop'
import { useGlassHover } from './useGlassHover'
import { ConversationLog } from '../xixi/ConversationLog'
import { ContextMeter } from '../xixi/ContextMeter'
import { restoreWithdrawnDraft } from '../xixi/draft'
import { ConversationMenu } from '../xixi/ConversationMenu'
import { TaskHandoff } from '../xixi/CompanionPanel'
import type { Handoff } from '../xixi/companionTypes'
import { TaskSteps } from './TaskSteps'
import type { XixiConversation } from '../xixi/useXixiConversation'
import { useChatDraftCompletion } from '../xixi/useXixiConversation'
import type { ChatAttachment } from '../xixi/types'
import './workbench.css'
import './readability.css'
import './theme.css'
import './focus-layout.css'

type Props = { active: boolean; data: ReturnType<typeof useSpatialTasks>; now: Date; onCapture: () => void; onNotice: (message: string) => void; chat: XixiConversation; onSettings: () => void }
type Timer = ReturnType<typeof useFocusTimer>
const NO_COMPLETED_SESSIONS: Readonly<Record<string, string>> = {}

function Glass({ appearance, children, className = '' }: { appearance: Appearance; children: ReactNode; className?: string }) {
  return <div className={`wb-glass ${className}`}>
    <MeasuredGlassSurface radius={appearance.radius} material={appearance} />
    <div className="wb-glass-content">{children}</div>
  </div>
}

export function Workbench(props: Props & { appearance: ReturnType<typeof useAppearance> }) {
  const phone = Boolean(document.documentElement.dataset.mobile)
  const appearance = { ...props.appearance, value: phone ? { ...props.appearance.value, radius: 20 } : props.appearance.value }
  const hover = useGlassHover(props.active)
  const style = {
    '--wb-width': `${appearance.value.width}px`, '--wb-font': `${appearance.value.font}px`,
    '--wb-row': `${appearance.value.row}px`, '--wb-gap': `${appearance.value.gap}px`,
    '--wb-top': `${appearance.value.top}px`, '--wb-radius': `${appearance.value.radius}px`,
    '--wb-shadow': appearance.value.shadow / 100, '--wb-background': 1 - appearance.value.background / 100,
    '--wb-columns': appearance.value.columns,
    '--wb-backdrop-filter': glassBlurFilter(appearance.value.backgroundBlur),
    // Small CSS glass details (tooltips) follow the chosen material blur.
    '--wb-material-blur': glassBlurFilter(appearance.value.blur),
  } as CSSProperties
  return <GlassSamplingContext.Provider value={props.active}><section className="workbench" {...hover} data-theme={appearance.value.theme} data-active={props.active} aria-label="工作台" inert={!props.active} aria-hidden={!props.active} style={style}>
    <div className="wb-background" aria-hidden="true" />
    <WorkbenchContent {...props} appearance={appearance.value} />
  </section></GlassSamplingContext.Provider>
}

function WorkbenchContent({ active, data, now, onCapture, onNotice, appearance, chat, onSettings }: Props & {
  appearance: Appearance
}) {
  const preview = false
  const [focusPage, setFocusPage] = useState(0)
  const timer = useFocusTimer('astaria-focus-v1', active)
  const planner = usePlanner(active)
  const tasks = data.tasks
  const scheduleLoading = planner.state === null && !planner.error
  const workspaceLoading = data.loading || scheduleLoading
  const workspaceError = data.loadError || planner.error
  const retryWorkspace = () => { data.retry(); void planner.refresh() }
  const scheduleBlocks = planner.state?.blocks
  const completedFreeTimeSessions = planner.state?.completedFreeTimeSessions ?? NO_COMPLETED_SESSIONS
  const scheduledMinutes = useMemo<ScheduledMinutes>(() => {
    const totals: Record<string, number> = {}
    for (const block of scheduleBlocks ?? []) {
      if (!block.taskId) continue
      const [startHour, startMinute] = block.start.split(':').map(Number)
      const [endHour, endMinute] = block.end.split(':').map(Number)
      const start = startHour * 60 + startMinute
      const end = endHour * 60 + endMinute
      const minutes = end - start
      if (Number.isFinite(minutes) && minutes > 0) totals[block.taskId] = (totals[block.taskId] ?? 0) + minutes
    }
    for (const task of tasks.filter(task => task.freeTimeGoalId)) {
      const block = taskSchedule(task, now, scheduleBlocks, completedFreeTimeSessions)
      const minutes = block ? Number(block.end.slice(0, 2)) * 60 + Number(block.end.slice(3)) - Number(block.start.slice(0, 2)) * 60 - Number(block.start.slice(3)) : 0
      totals[task.id] = minutes
    }
    return totals
  }, [tasks, now, scheduleBlocks, completedFreeTimeSessions])
  const groups = useMemo(() => taskGroups(tasks, now, scheduleBlocks, completedFreeTimeSessions), [tasks, now, scheduleBlocks, completedFreeTimeSessions])
  // The planner already refreshes this optional projection with its existing
  // snapshot reads; the workbench only forwards it, never fetches it again.
  const scheduleExplanations = planner.state?.scheduleExplanations
  const briefing = useMemo(() => buildWorkbenchBriefing(tasks, now, timer.durations.focusMin, timer.getSpentMs, scheduledMinutes, scheduleBlocks, completedFreeTimeSessions, scheduleExplanations), [tasks, now, timer.durations.focusMin, timer.getSpentMs, timer.session, scheduledMinutes, scheduleBlocks, completedFreeTimeSessions, scheduleExplanations])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedSession, setSelectedSession] = useState<{ id?: string; taskId: string; date: string; start: string; end: string } | undefined>(undefined)
  const selectedSessionId = selectedSession?.id
  const [transitioning, setTransitioning] = useState(false)
  const [timingOpen, setTimingOpen] = useState(false)
  const [error, setError] = useState('')
  const [removeCandidate, setRemoveCandidate] = useState<Task | null>(null)
  const [assistance, setAssistance] = useState<{ taskId: string; text: string; revision: number } | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const deadlineHeading = useRef<HTMLHeadingElement>(null)
  const [handoffRequest, setHandoffRequest] = useState<{ field: 'progress' | 'obstacle' | 'nextStep'; revision: number } | null>(null)
  const [savedHandoff, setSavedHandoff] = useState<Handoff | null>(null)
  const handoffOpener = useRef<HTMLElement | null>(null)
  const [deadlineReturnId, setDeadlineReturnId] = useState<string | null>(null)
  const taskOpener = useRef<HTMLElement | null>(null)
  const chooserScroll = useRef(0)
  const selectionFocus = useRef<{ returning: boolean; previousId: string | null } | null>(null)
  const [recentCompletion, setRecentCompletion] = useState<string | null>(null)
  const [reopeningId, setReopeningId] = useState<string | null>(null)
  const [sessionMutationId, setSessionMutationId] = useState<string | null>(null)
  const reopening = useRef(false)
  const scroll = useRef<HTMLDivElement>(null)
  const transitionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const selected = tasks.find(task => task.id === selectedId && !task.deletedAt && task.status !== 'dropped')
  const currentSession = scheduleBlocks?.find(block => block.id === selectedSessionId && block.taskId === selectedId)
  const sessionUnchanged = selectedSession && currentSession && (['taskId', 'date', 'start', 'end'] as const).every(key => currentSession[key] === selectedSession[key])
  const selectedAction = selected && planner.state && sessionUnchanged ? freeTimeCompletionAction(selected, planner.state, selectedSessionId) : null
  const selectedDone = selected?.freeTimeGoalId ? Boolean(selectedAction?.completed) : selected?.status === 'done'
  const selectedMissingSession = Boolean(selected?.freeTimeGoalId && !selectedAction)
  const selectedBlock = selected?.freeTimeGoalId ? scheduleBlocks?.find(block => block.id === selectedSessionId && block.taskId === selected.id) : undefined
  const session = timer.session?.taskId === selectedId ? timer.session : null
  const busy = Boolean(reopeningId || sessionMutationId) || (!preview && (data.saving || workspaceLoading || Boolean(workspaceError)))
  const selectionPending = useRef<string | null>(null)
  const startContext = useRef({ active, selectedId, mounted: true })
  const startRevision = useRef(0)
  startContext.current.active = active
  startContext.current.selectedId = selectedId

  useEffect(() => {
    startRevision.current += 1
    if (!active) { timer.pause(); return }
    const frame = requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [active, timer.pause])
  useEffect(() => {
    startContext.current.mounted = true
    return () => { startContext.current.mounted = false; clearTimeout(transitionTimer.current) }
  }, [])
  useEffect(() => {
    if (selectedId && (!selected || selectedDone || selectedMissingSession)) timer.pause()
    if (active && selectedDone) heading.current?.focus({ preventScroll: true })
  }, [active, selectedId, Boolean(selected), selectedDone, selectedMissingSession, timer.pause])
  useLayoutEffect(() => {
    if (transitioning || !selectionFocus.current) return
    const request = selectionFocus.current
    selectionFocus.current = null
    if (!active) return
    const origin = taskOpener.current?.getAttribute('data-focus-origin')
    const fromDeadline = taskOpener.current?.hasAttribute('data-deadline-id')
    const originSelector = origin ? `[data-focus-origin="${CSS.escape(origin)}"]` : `[${fromDeadline ? 'data-deadline-id' : 'data-task-id'}="${CSS.escape(request.previousId ?? '')}"]`
    const candidate = request.returning && request.previousId ? scroll.current?.querySelector<HTMLElement>(originSelector) : null
    const previous = candidate && !candidate.closest('[inert]') ? candidate : request.returning && request.previousId ? scroll.current?.querySelector<HTMLElement>(`.wb-task[data-task-id="${CSS.escape(request.previousId)}"]`) : null
    if (fromDeadline && request.returning && request.previousId) {
      // The timeline resolves its page and width in a child layout effect, then
      // animates the track. Restore focus only after that page is measurable and
      // the track has stopped moving; otherwise the parent can focus an inert
      // off-page node during the first frame at narrow widths.
      let frame = 0
      let lastGeometry = ''
      let stableFrames = 0
      const restoreDeadline = () => {
        const scroller = scroll.current
        if (!scroller) return
        const timeline = scroller.querySelector<HTMLElement>('.wb-deadline-timeline')
        const target = scroller.querySelector<HTMLElement>(originSelector)
        if (!target) {
          // Completion or an external deletion can remove the original node.
          const fallback = scroller.querySelector<HTMLElement>(`.wb-task[data-task-id="${CSS.escape(request.previousId!)}"]`) ?? heading.current
          scroller.scrollTo({ top: 0, behavior: 'instant' })
          fallback?.focus({ preventScroll: true })
          return
        }
        const chooser = scroller.querySelector<HTMLElement>('.wb-chooser')
        const moving = chooser?.getAnimations({ subtree: true }).some(animation => animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().endTime))
        const box = target.getBoundingClientRect()
        const geometry = [box.left, box.top + scroller.scrollTop, box.width, box.height, scroller.scrollHeight].map(value => value.toFixed(2)).join(',')
        stableFrames = geometry === lastGeometry ? stableFrames + 1 : 0
        lastGeometry = geometry
        if (target.closest('[inert]') || timeline?.dataset.measured !== 'true' || moving || box.width === 0 || stableFrames < 2) {
          frame = requestAnimationFrame(restoreDeadline)
          return
        }
        scroller.scrollTo({ top: chooserScroll.current, behavior: 'instant' })
        const viewportBox = scroller.getBoundingClientRect()
        const targetBox = target.getBoundingClientRect()
        const offset = targetBox.top < viewportBox.top ? targetBox.top - viewportBox.top
          : targetBox.bottom > viewportBox.bottom ? targetBox.bottom - viewportBox.bottom : 0
        if (offset) scroller.scrollTo({ top: scroller.scrollTop + offset, behavior: 'instant' })
        target.focus({ preventScroll: true })
      }
      frame = requestAnimationFrame(restoreDeadline)
      return () => cancelAnimationFrame(frame)
    }
    scroll.current?.scrollTo({ top: previous ? chooserScroll.current : 0 })
    ;(previous ?? heading.current)?.focus({ preventScroll: true })
    previous?.scrollIntoView({ block: 'nearest' })
  }, [active, selectedId, transitioning])
  useEffect(() => {
    if (session?.phase !== 'finished' || !active) return
    onNotice(`${preview ? '示例 · ' : ''}${session.mode === 'focus' ? '这一轮专注结束，可以休息一下' : '休息结束，准备好再开始'}`)
  }, [session?.phase, session?.mode, active, preview, onNotice])

  const switchTo = (id: string | null) => {
    setRemoveCandidate(null)
    const nextTask = tasks.find(task => task.id === id)
    const nextSession = nextTask?.freeTimeGoalId ? taskSchedule(nextTask, now, scheduleBlocks, completedFreeTimeSessions) : undefined
    startRevision.current += 1
    clearTimeout(transitionTimer.current)
    if (id !== null) {
      taskOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setDeadlineReturnId(taskOpener.current?.hasAttribute('data-deadline-id') ? id : null)
      chooserScroll.current = scroll.current?.scrollTop ?? 0
    }
    timer.pause()
    setError('')
    setAssistance(null)
    setTimingOpen(false)
    setHandoffRequest(null)
    setSavedHandoff(null)
    setTransitioning(true)
    selectionPending.current = id
    const finish = () => {
      // Restore focus after React has committed the new, non-inert stage.
      selectionFocus.current = { returning: selectionPending.current === null, previousId: selectedId }
      setFocusPage(0)
      setSelectedId(selectionPending.current)
      setSelectedSession(nextSession ? { ...nextSession } : undefined)
      if (selectionPending.current) timer.selectTask(selectionPending.current)
      setTransitioning(false)
    }
    transitionTimer.current = setTimeout(finish, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150)
  }
  const updateStatus = async (task: Task, status: TaskStatus) => {
    await data.setStatus(task.id, status)
  }
  const removeSelected = async () => {
    if (!removeCandidate || removeCandidate.id !== selectedId || removeCandidate.freeTimeGoalId || busy || reopening.current) return
    reopening.current = true
    startRevision.current += 1
    timer.pause()
    setError('')
    try {
      await data.remove(removeCandidate.id, removeCandidate.updatedAt)
      notifyLocalDataChange()
      onNotice(`已删除「${removeCandidate.title}」及其关联安排`)
      switchTo(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '事项尚未删除，请重试')
      setRemoveCandidate(null)
    } finally { reopening.current = false }
  }
  const start = async () => {
    if (!selected || busy || selectedDone || selectedMissingSession || reopening.current) return
    setError('')
    const revision = startRevision.current
    try {
      if (!selected.freeTimeGoalId && selected.status === 'todo' && session?.mode === 'focus') await updateStatus(selected, 'doing')
      if (revision !== startRevision.current || !startContext.current.mounted || !startContext.current.active || startContext.current.selectedId !== selected.id) return
      timer.start()
    } catch (reason) { setError(reason instanceof Error ? reason.message : '暂时无法开始，请重试') }
  }
  const complete = async () => {
    if (!selected || busy || selectedDone || selectedMissingSession || reopening.current) return
    reopening.current = true
    setError('')
    try {
      if (selected.freeTimeGoalId) {
        if (!selectedAction || selectedAction.completed) return
        setSessionMutationId(selectedSessionId ?? null)
        await localApi(selectedAction.path, selectedAction.input)
        await planner.refresh()
        notifyLocalDataChange()
        timer.pause()
        onNotice(`已完成「${selected.title}」本次余时`)
        return
      }
      await updateStatus(selected, 'done')
      timer.pause()
      setRecentCompletion(selected.id)
      onNotice(`${preview ? '示例 · ' : ''}已完成「${selected.title}」`)
    } catch (reason) { setError(reason instanceof Error ? reason.message : '暂时未能保存，请重试'); await planner.refresh() }
    finally { reopening.current = false; setSessionMutationId(null) }
  }
  const leaveHandoff = (field: 'progress' | 'obstacle' | 'nextStep' = 'progress') => {
    startRevision.current += 1
    timer.pause()
    setTimingOpen(false)
    handoffOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setHandoffRequest({ field, revision: Date.now() })
  }
  const closeHandoff = () => {
    setHandoffRequest(null)
    requestAnimationFrame(() => {
      if (!startContext.current.active) return
      const opener = handoffOpener.current
      if (opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true })
      else heading.current?.focus({ preventScroll: true })
    })
  }
  const askForSteps = () => {
    if (!selected) return
    setFocusPage(2)
    setAssistance({ taskId: selected.id, text: `请把「${selected.title}」拆成可以逐项勾选的任务步骤，保存在当前事项中。作业要求：`, revision: Date.now() })
  }
  const reopen = async (task: Task) => {
    const sessionTask = Boolean(task.freeTimeGoalId && task.status !== 'done')
    if (busy || reopening.current || (sessionTask ? !selectedAction?.completed : task.status !== 'done')) return
    reopening.current = true
    setReopeningId(task.id)
    setError('')
    try {
      if (sessionTask) {
        if (!selectedAction?.completed || task.id !== selectedId) return
        await localApi(selectedAction.path, selectedAction.input)
        await planner.refresh()
        notifyLocalDataChange()
      } else await data.reopen(task.id, task.updatedAt)
      timer.pause()
      setRecentCompletion(current => current === task.id ? null : current)
      onNotice(`${preview ? '示例 · ' : ''}已撤回「${task.title}」的完成状态，专注记录已保留`)
      requestAnimationFrame(() => {
        if (!startContext.current.active || !startContext.current.mounted) return
        const target = selectedId === task.id ? heading.current : scroll.current?.querySelector<HTMLElement>(`.wb-task[data-task-id="${CSS.escape(task.id)}"]`)
        target?.focus({ preventScroll: true })
      })
    } catch (reason) { setError(reason instanceof Error ? reason.message : '完成状态尚未撤回，请重试') }
    finally { reopening.current = false; setReopeningId(null) }
  }
  const collections = useTaskCollections(tasks, now, id => switchTo(id), task => {
    const schedule = taskSchedule(task, now, scheduleBlocks, completedFreeTimeSessions)
    return schedule ? scheduleDisplay(schedule, now) : '待安排'
  }, task => {
    const schedule = taskSchedule(task, now, scheduleBlocks, completedFreeTimeSessions)
    return schedule ? `${schedule.date}T${schedule.start}` : task.startAt ?? '9999'
  })
  const entries = taskEntries([...groups.available, ...groups.later], tasks)
  const availableIds = new Set(groups.available.map(task => task.id))
  const availableEntries = entries.filter(entry => entry.kind === 'task' ? availableIds.has(entry.id) : entry.visible.some(task => availableIds.has(task.id)))
  const laterEntries = entries.filter(entry => !availableEntries.includes(entry))
  const renderEntry = (entry: TaskEntry, recommended = false) => entry.kind === 'task' ? renderTask(entry.task, recommended) : <button key={entry.id} type="button" className="wb-task wb-glass wb-task-collection" data-task-id={entry.visible[0].id} data-task-collection={entry.id} data-focus-origin={entry.id} disabled={busy || transitioning} onClick={event => collections.open(entry, event.currentTarget)}>
    <MeasuredGlassSurface radius={appearance.radius} material={appearance} />
    <span className="wb-task-body"><span className="wb-task-top"><strong><CollectionIcon />{entry.name}</strong><Icon name="arrow" className="wb-task-arrow" /></span>
      <span className="wb-task-detail"><span>{collectionProgress(entry)}</span></span>
      <span className="wb-task-meta"><span className="wb-meta-value"><Icon name="calendar" /><span>{entry.due ? `截止 ${deadlineLabel(entry.visible[0], now)}` : '未设 DDL'}</span></span><span className="wb-meta-value"><Icon name="hourglass" /><span>{collectionRemaining(entry)}</span></span></span>
    </span>
  </button>
  const renderTask = (task: Task, recommended = false) => { const schedule = taskSchedule(task, now, scheduleBlocks, completedFreeTimeSessions); return <button key={task.id} className="wb-task wb-glass" data-task-id={task.id} data-recommended={recommended} onClick={() => switchTo(task.id)} disabled={busy || transitioning}>
    <MeasuredGlassSurface radius={appearance.radius} material={appearance} />
    <span className="wb-task-body">
      <span className="wb-task-top"><strong>{task.title}</strong>{recommended ? <span className="wb-recommendation" role="img" aria-label={scheduleExplanations?.[task.id]?.length ? "析熙说明" : "当前事项"} title={scheduleExplanations?.[task.id]?.length ? "析熙说明" : "当前事项"}><Icon name="xixi" /></span> : <Icon name="arrow" className="wb-task-arrow" />}</span>
      <span className="wb-task-detail"><span>{scheduleExplanations?.[task.id]?.[0] || (schedule ? scheduleStatusLabel(schedule, now) : undefined) || task.notes || recommendationReason(task, now)}</span></span>
      {appearance.metadata && <span className="wb-task-meta">
        <span className="wb-meta-value" title={`课程或分类：${taskArea(task)}`}><Icon name="book" /><span>{taskArea(task)}</span></span>
        <span className="wb-meta-value" title={schedule ? '日历安排' : task.startAt && agendaDate(task.startAt) ? '安排日期' : '截止时间'}><Icon name="calendar" /><span>{schedule ? scheduleDisplay(schedule, now) : task.startAt && agendaDate(task.startAt) ? `${shortTimestamp(task.startAt, now)}安排` : task.due ? `${deadlineLabel(task, now)}截止` : '待安排'}</span></span>
        {effectiveEstimate(task, scheduledMinutes) !== undefined ? <span className="wb-meta-value" title={planningEstimateLabel(task, scheduledMinutes) ?? '用时'}><Icon name="hourglass" /><span className="p0-sr-only">用时</span>{planningEstimateLabel(task, scheduledMinutes)}</span> : null}
      </span>}
      {appearance.progress && timer.getSpentMs(task.id) > 0 && <span className="wb-task-spent wb-meta-value" title="累计专注"><Icon name="timer" /><span className="p0-sr-only">累计专注</span>{spentLabel(timer.getSpentMs(task.id))}</span>}
    </span>
  </button> }

  return <div className="wb-scroll workspace-page-viewport" data-guide-state={workspaceError ? 'error' : workspaceLoading ? 'loading' : groups.available.length ? 'ready' : 'empty'} data-focus={Boolean(selected && session)} ref={scroll}>
    <div className="wb-container workspace-page-container">
      {selected && session && <div className="wb-toolbar"><div className="wb-location"><button className="wb-back wb-icon-button" aria-label={selectedDone ? '选择下一项' : '重新选择'} onClick={() => switchTo(null)} disabled={busy || transitioning}><Icon name="back" /></button><span className="wb-eyebrow">工作台</span></div></div>}
      <div className="wb-stage" data-leaving={transitioning} inert={transitioning}>
      {selectedId === null ? <div className="wb-chooser wb-enter" key="chooser">
        <WorkspaceHeading className="wb-heading wb-overview-heading" title="工作台" description="今天的重点，接下来的截止，都在这里" headingRef={heading}>
          <dl className="workspace-metrics wb-today-metrics"><div><dt>可开始</dt><dd>{!preview && (workspaceLoading || workspaceError) ? '—' : briefing.availableCount}</dd></div><div><dt>24h 内截止</dt><dd>{!preview && (data.loading || data.loadError) ? '—' : briefing.dueSoonCount}</dd></div><div><dt>今日完成</dt><dd>{!preview && (data.loading || data.loadError) ? '—' : briefing.completedTodayCount}</dd></div></dl>
        </WorkspaceHeading>
        <div className="wb-overview-layout">
        <Glass appearance={appearance} className="wb-briefing-panel"><div className="wb-briefing-content">
          {(preview || (!workspaceLoading && !workspaceError)) && <XixiBriefing embedded tasks={tasks} briefing={briefing} appearance={appearance} preview={preview} disabled={busy || transitioning} focusMin={timer.durations.focusMin} restMin={timer.durations.restMin} onSelect={switchTo} onCapture={onCapture} />}
          <UpcomingDeadlines embedded ref={deadlineHeading} revealTaskId={deadlineReturnId ?? undefined} appearance={appearance} tasks={tasks} now={now} disabled={busy || transitioning} loading={!preview && workspaceLoading} error={preview ? '' : workspaceError} highlighted={false} scheduleExplanations={scheduleExplanations} onSelect={id => {
            const group = taskEntries(tasks).find(entry => entry.kind === 'collection' && entry.tasks.some(task => task.id === id))
            if (group?.kind === 'collection' && document.activeElement instanceof HTMLElement) collections.open(group, document.activeElement)
            else switchTo(id)
          }} onRetry={retryWorkspace} focusMin={timer.durations.focusMin} getSpentMs={timer.getSpentMs} scheduledMinutes={scheduledMinutes} />
        </div></Glass>
        <div className="wb-task-sections">
        {!preview && workspaceLoading ? <p role="status" className="wb-empty">正在读取事项与日历安排</p> : !preview && workspaceError ? <div className="wb-empty" role="alert"><p>{workspaceError}</p><button className="wb-action" onClick={retryWorkspace}>重新读取</button></div> : <>
          <section className="wb-available" aria-labelledby="wb-available-heading"><header className="wb-section-heading"><h3 id="wb-available-heading">现在可以开始 <span>{availableEntries.length}</span></h3><button type="button" className="wb-inline-button" disabled={busy || transitioning || !tasks.length} onClick={event => collections.edit(event.currentTarget)}>归类事项</button></header>
          <div className="wb-task-grid">{availableEntries.map((entry, index) => renderEntry(entry, index === 0))}</div>
          {availableEntries.length === 0 && <Glass appearance={appearance} className="wb-empty"><p>{groups.later.length ? '当前没有临近的安排，事项保留在稍后安排中' : '暂时没有待做的事项'}</p><button className="wb-action" onClick={onCapture}>交给析熙</button></Glass>}
          {groups.available.length > 0 && <p className="wb-rule-note">已排事项提前 20 分钟出现，原安排结束后仍可继续</p>}
          </section>
          <section className="wb-later" aria-labelledby="wb-later-heading"><header className="wb-section-heading"><h3 id="wb-later-heading">稍后安排 <span>{laterEntries.length}</span></h3><span>临近安排时进入上方</span></header><div className="wb-task-grid">{laterEntries.map(entry => renderEntry(entry))}</div>{laterEntries.length === 0 && <p className="wb-section-empty">后面的时间，暂时留白</p>}</section>
          {appearance.completed && <CompletedTasks tasks={groups.completed} now={now} disabled={busy || transitioning} recentCompletion={recentCompletion} reopeningId={reopeningId} getSpentMs={timer.getSpentMs} onReopen={task => void reopen(task)} />}
        </>}
        </div></div>
        {collections.notice}
        {error && <p className="wb-error" role="alert">{error}</p>}
        <p className="wb-bottom-note">一次只专注一件事 <span>·</span> 默认 {timer.durations.focusMin} 分钟专注 / {timer.durations.restMin} 分钟休息 <button className="wb-inline-button" aria-expanded={timingOpen} onClick={() => setTimingOpen(value => !value)}>调整时长</button></p>
        <DurationControls timer={timer} open={timingOpen} />
      </div> : selected && session && !selectedMissingSession ? <div className="wb-focus wb-enter" key={selectedId}>
        <FocusPages page={focusPage} onPage={setFocusPage}>
          <Glass appearance={appearance} className="wb-focus-main">
            <div className="wb-focus-modes" data-mode={handoffRequest ? 'handoff' : 'focus'}>
            <div className="wb-focus-view" data-view="focus" inert={Boolean(handoffRequest)} aria-hidden={Boolean(handoffRequest)}>
            <div className="wb-focus-details">
            <div className="wb-focus-title-row"><span className="wb-eyebrow">{selectedDone ? selected.freeTimeGoalId ? '本次余时，完成了' : '这一项，完成了' : '当前专注'}</span>{!selected.freeTimeGoalId && <button type="button" className="wb-inline-button" disabled={busy || transitioning} aria-expanded={removeCandidate?.id === selected.id} onClick={() => { timer.pause(); setRemoveCandidate(selected) }}>删除事项</button>}</div>
            <h2 ref={heading} tabIndex={-1}>{selected.title}</h2>
            {appearance.metadata && <p className="wb-focus-meta">{taskArea(selected)}{selected.due && ` · ${deadlineLabel(selected, now)}截止`}{selectedBlock && ` · ${scheduleDisplay(selectedBlock, now)}`}{effectiveEstimate(selected, scheduledMinutes) !== undefined && ` · ${planningEstimateLabel(selected, scheduledMinutes)}`}</p>}
            <p className="wb-focus-note">{selected.notes || '先做一个能够推进它的小步骤'}</p>
            </div>
            {removeCandidate?.id === selected.id && <section className="wb-delete-confirm" aria-label="确认删除事项"><p>删除「{removeCandidate.title}」？截止提醒和全部关联时段也会移除。</p><div><button type="button" className="wb-secondary" disabled={busy} onClick={() => setRemoveCandidate(null)}>保留事项</button><button type="button" className="wb-secondary" disabled={busy} onClick={() => void removeSelected()}>确认删除事项</button></div></section>}
            {selectedDone ? <div className="wb-finished wb-enter"><span className="wb-finished-mark" aria-hidden="true">✓</span><p>专注了 {spentLabel(session.spentMs)}</p><div className="wb-clock-actions"><button className="wb-action" disabled={busy} onClick={() => switchTo(null)}>选择下一项</button><button type="button" className="wb-secondary wb-reopen wb-meta-value" title="撤回完成" aria-label="撤回完成" disabled={busy} onClick={() => void reopen(selected)}><Icon name="undo" /><span>{reopeningId === selected.id ? '正在撤回' : '撤回完成'}</span></button></div></div> : <>
              <div className="wb-clock-area">
                <div className="wb-clock" role="timer" aria-live="off" aria-label={`${session.mode === 'focus' ? '专注' : '休息'}剩余 ${Math.ceil(session.remainingMs / 1000)} 秒`}>{clockLabel(session.remainingMs)}</div>
                <p className="wb-clock-state" key={`${session.mode}-${session.phase}`} role="status">{clockState(session)}</p>
                {appearance.progress && <div className="wb-progress" role="progressbar" aria-label="本轮进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(100 * session.elapsedMs / session.durationMs)}><span style={{ transform: `scaleX(${Math.min(1, session.elapsedMs / session.durationMs)})` }} /></div>}
                <div className="wb-clock-actions">
                  <div className="wb-focus-primary-actions">
                    {session.phase === 'finished' ? session.mode === 'focus' ? <button className="wb-action" onClick={timer.startRest}>休息 {timer.durations.restMin} 分钟</button> : <button className="wb-action" onClick={timer.nextFocus}>准备下一轮</button> : session.phase === 'running' ? <button className="wb-action" onClick={timer.pause}>暂停</button> : <button className="wb-action" disabled={busy} onClick={() => void start()}>{session.phase === 'paused' ? '继续' : '开始'}{session.mode === 'focus' ? '专注' : '休息'}</button>}
                    <button type="button" className="wb-handoff-trigger" disabled={busy || preview} onClick={() => leaveHandoff()}>留个接力</button>
                  </div>
                  {session.phase === 'finished' && session.mode === 'focus' && <button className="wb-secondary" onClick={timer.nextFocus}>继续专注</button>}
                  <button className="wb-secondary" disabled={busy} onClick={() => void complete()}>{(data.saving || sessionMutationId) && !preview ? '保存中' : selected.freeTimeGoalId ? '完成本次' : '完成事项'}</button>
                </div>
              </div>
              <div className="wb-focus-bottom"><span className="wb-meta-value" title="累计专注"><Icon name="timer" /><span className="p0-sr-only">累计专注</span>{spentLabel(session.spentMs)}</span><button className="wb-inline-button wb-icon-button" aria-label="专注设置" data-tooltip="专注设置" aria-expanded={timingOpen} onClick={() => setTimingOpen(value => !value)}><Icon name="settings" /><span className="wb-tooltip" role="tooltip">专注设置</span></button></div>
              <DurationControls timer={timer} open={timingOpen} />
            </>}
            {savedHandoff?.taskId === selected.id && <button type="button" className="wb-handoff-summary" onClick={() => leaveHandoff('nextStep')} disabled={busy}><Icon name="check" /><span><small>已保存接力</small><span>{savedHandoff.nextStep ? `下一步：${savedHandoff.nextStep}` : savedHandoff.progress || '回来时，从这里接着做'}</span></span><Icon name="arrow" /></button>}
            {(error || timer.storageError) && <p className="wb-error" role="alert">{error || timer.storageError}</p>}
            </div>
            <div className="wb-focus-view wb-focus-handoff" data-view="handoff" inert={!handoffRequest} aria-hidden={!handoffRequest} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeHandoff() } }}>
              <header className="wb-handoff-heading"><span className="wb-eyebrow">接力现场</span><button type="button" className="wb-handoff-back" onClick={closeHandoff}><Icon name="back" />回到专注</button></header>
              <h2>{selected.title}</h2>
              <div className="wb-handoff-clock"><Icon name="timer" /><span>{clockLabel(session.remainingMs)}</span><small>{session.phase === 'paused' ? '已暂停' : '待继续'} · 累计 {spentLabel(session.spentMs)}</small></div>
              <TaskHandoff key={selected.id} taskId={selected.id} embedded disabled={busy || transitioning || !active || !handoffRequest} focusRequest={handoffRequest} onLoaded={setSavedHandoff} onSaved={value => { setSavedHandoff(value); closeHandoff(); onNotice('接力已保存，下次从这里继续') }} />
            </div>
            </div>
          </Glass>
          <Glass appearance={appearance} className="wb-focus-steps">
            <TaskSteps key={selected.id} task={selected} disabled={busy || transitioning || !active} onRequestSteps={askForSteps} />
          </Glass>
          <XixiContext key={selected.id} task={selected} now={now} active={active && !transitioning} preview={preview} appearance={appearance} chat={chat} onSettings={onSettings} assistance={assistance?.taskId === selected.id ? assistance : null} />
        </FocusPages>
      </div> : <div className="wb-empty wb-enter"><h2 ref={heading} tabIndex={-1}>{selectedMissingSession ? '这次余时安排已变更，请重新选择' : '这项任务已不在待办中'}</h2><button className="wb-action" onClick={() => switchTo(null)}>返回选择</button></div>}
      </div>
      {preview && <p className="wb-preview-footnote">示例数据仅用于体验界面，不会写入你的事项</p>}
    </div>
    {collections.dialog}
  </div>
}

function DurationControls({ timer, open }: { timer: Timer; open: boolean }) {
  return <div className="wb-duration-reveal" data-open={open} inert={!open} aria-hidden={!open}><div>
  <div className="wb-duration" aria-label="专注时长设置">
    <label><span>专注</span><input aria-label="专注分钟" type="range" min={5} max={120} step={5} value={timer.durations.focusMin} onChange={event => timer.setDurations({ ...timer.durations, focusMin: Number(event.target.value) })} /><output>{timer.durations.focusMin} 分钟</output></label>
    <label><span>休息</span><input aria-label="休息分钟" type="range" min={1} max={30} step={1} value={timer.durations.restMin} onChange={event => timer.setDurations({ ...timer.durations, restMin: Number(event.target.value) })} /><output>{timer.durations.restMin} 分钟</output></label>
    <small>进行中的计时保持不变，新时长从下一轮开始</small>
    {timer.preferenceError && <p className="wb-error" role="alert">{timer.preferenceError}<button type="button" className="wb-inline-button" onClick={timer.retrySaveDurations}>重试保存</button></p>}
  </div></div></div>
}

function XixiContext({ task, now, active, preview, appearance, chat, onSettings, assistance }: { task: Task; now: Date; active: boolean; preview: boolean; appearance: Appearance; chat: XixiConversation; onSettings: () => void; assistance: { text: string; revision: number } | null }) {
  const key = `${preview ? 'preview' : 'real'}-${task.id}`
  const [draft, setDraft] = useState(() => { try { return sessionStorage.getItem(`astaria-xixi-${key}`) ?? '' } catch { return '' } })
  const [warning, setWarning] = useState('')
  const image = useChatAttachment(preview || chat.busy || chat.loading)
  const { attachments, setAttachments, removeAttachment, cancelReading } = image
  useChatImageDropTarget(active && !preview, files => { draftRevision.current += 1; void image.selectFiles(files) })
  const draftRevision = useRef(0)
  const captureDraftCompletion = useChatDraftCompletion(`astaria-xixi-${key}`, draft, attachments, draftRevision, () => {
    setDraft(''); setAttachments([])
  })
  const composeForm = useRef<HTMLFormElement>(null)
  useEffect(() => {
    if (!assistance || preview) return
    setDraft(value => restoreWithdrawnDraft(value, assistance.text))
    draftRevision.current += 1
    const frame = requestAnimationFrame(() => {
      const input = composeForm.current?.querySelector('textarea')
      if (!document.documentElement.dataset.mobile) input?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
      input?.focus({ preventScroll: true })
      input?.setSelectionRange(input.value.length, input.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [assistance, preview])
  useEffect(() => {
    try { sessionStorage.setItem(`astaria-xixi-${key}`, draft); setWarning('') }
    catch { setWarning('草稿暂未保存，离开前请复制') }
  }, [key, draft])
  const send = async () => {
    if (preview || chat.busy || chat.loading || image.isReading() || (!draft.trim() && !attachments.length)) return
    const sent = draft
    await chat.send(sent, { page: 'workbench', taskId: task.id, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }, attachments.length ? attachments : undefined, undefined, captureDraftCompletion())
  }
  const restoreDraft = (text: string, restored?: ChatAttachment[]) => {
    draftRevision.current += 1
    setDraft(value => restoreWithdrawnDraft(value, text))
    setAttachments(restored ?? [])
    requestAnimationFrame(() => {
      const input = composeForm.current?.querySelector('textarea')
      input?.focus({ preventScroll: true })
      input?.setSelectionRange(input.value.length, input.value.length)
    })
  }
  return <Glass appearance={appearance} className="wb-xixi">
    <header><strong>析熙</strong><ConversationMenu chat={chat} disabled={preview} /></header>
    <div className="wb-xixi-context"><span>正在一起看</span><p>{task.title}</p>{task.due && <small>{deadlineLabel(task, now)}截止</small>}</div>
    {preview ? <p className="xixi-preview-message">这里是示例事项，退出示例后就可以和我聊真实安排</p>
      : <ConversationLog chat={chat} active={active} onSettings={onSettings} context={{ page: 'workbench', taskId: task.id, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }} onSent={() => {}} onRetracted={restoreDraft} />}
    <form ref={composeForm} className="xixi-compose" onSubmit={event => { event.preventDefault(); void send() }}>
      <label className="p0-sr-only" htmlFor="wb-xixi-input">结合当前事项和析熙对话</label>
      <XixiInput value={draft} onChange={value => { draftRevision.current += 1; setDraft(value) }} disabled={preview || chat.busy} onSubmit={() => void send()} />
      <ChatAttachmentPreview attachments={attachments} error={image.error} reading={image.reading} readingLabel={image.readingLabel} onRemove={index => { draftRevision.current += 1; removeAttachment(index) }} onCancelReading={() => { draftRevision.current += 1; cancelReading() }} disabled={preview || chat.busy} />
      <footer><div className="xixi-compose-tools"><ContextMeter key={chat.conversation?.conversationId} chat={chat} />{warning && <small>{warning}</small>}{preview && <small>示例草稿不会发送</small>}</div><div className="xixi-send-actions">
        <ChatAttachmentPicker id="wb-image-upload" onFiles={files => { draftRevision.current += 1; void image.selectFiles(files) }} disabled={preview || chat.busy || chat.loading} />
        <button type="submit" className="wb-action xixi-send" disabled={preview || image.reading || chat.busy || chat.loading || (!draft.trim() && !attachments.length)}>{chat.sending ? '正在想' : '发给析熙'}</button>
      </div></footer>
      {!preview && chat.error && <p className="xixi-send-error" role="alert">{chat.error}{!chat.status?.configured && <button type="button" className="xixi-text-button" onClick={onSettings}>打开设置</button>}</p>}
      {!preview && chat.waitingNotice && <p className="xixi-delivery" role="status">{chat.waitingNotice}</p>}
    </form>
  </Glass>
}

function clockLabel(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}
function shortTimestamp(value: string, now: Date) {
  const date = agendaDate(value)
  if (!date) return '时间待确认'
  const day = new Intl.DateTimeFormat('zh-CN', { ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' as const } : {}), month: 'numeric', day: 'numeric' }).format(date)
  return value.length === 10 ? day : `${day} ${new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)}`
}
function spentLabel(ms: number) {
  return ms < 60000 ? `${Math.floor(ms / 1000)} 秒` : `${Math.floor(ms / 60000)} 分钟`
}
function clockState(session: NonNullable<Timer['session']>) {
  if (session.phase === 'finished') return session.mode === 'focus' ? '这一轮结束了，任务由你决定何时完成' : '休息结束，准备好再开始'
  if (session.phase === 'paused') return '已暂停，进度留在这里'
  if (session.phase === 'ready') return '准备好了，就开始'
  return session.mode === 'focus' ? '现在，只做这一件事' : '休息一下，暂时放下任务'
}
