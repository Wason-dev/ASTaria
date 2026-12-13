import type { FreeTimeGoal, Wish } from '../xixi/companionTypes'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent } from 'react'
import type { Task, TaskStatus } from '../domain/task'
import type { SceneCamera } from '../spatial/scene'
import { readableDate, STATUS_LABELS } from '../spatial/scene'
import { useSceneCamera } from '../spatial/useSceneCamera'
import { attachKeyboardReturn } from './keyboardReturn'
import { supportsGlassRefraction } from './glassRendering'
import { observeKeyboardNavigation } from '../ui/keyboardNavigation'
import '../ui/keyboard-navigation.css'
import { useSpatialTasks } from '../spatial/useSpatialTasks'
import { GlassRenderingContext, GlassSamplingContext, GlassSurface, MeasuredGlassSurface } from './GlassSurface'
import type { GlassGeometryHandle } from './GlassSurface'
import { FloatingGlassSurface } from '../ui/FloatingGlassSurface'
import { glassOverlayExit } from '../ui/glassOverlayExit'
import { HomeStatus } from './HomeStatus'
import { HomeAgenda } from './HomeAgenda'
import { HomeDeadlinePicker } from './HomeDeadlinePicker'
import { useLocalTime } from './useLocalTime'
import { useAppearance } from '../workbench/appearance'
import { useChatDraftCompletion, useXixiConversation } from '../xixi/useXixiConversation'
import { ConversationLog } from '../xixi/ConversationLog'
import { ConversationMenu } from '../xixi/ConversationMenu'
import { ContextMeter } from '../xixi/ContextMeter'
import { ChatAttachmentPicker, ChatAttachmentPreview } from '../xixi/ChatAttachmentPicker'
import { useChatAttachment } from '../xixi/useChatAttachment'
import { ChatImageDropProvider } from '../xixi/ChatImageDrop'
import type { ChatAttachment } from '../xixi/types'
import { useChatSubmitKey } from '../xixi/useChatSubmitKey'
import { restoreWithdrawnDraft } from '../xixi/draft'
import { selectCurrentTask } from './currentTask'
import { notifyLocalDataChange } from '../stores/migration'
import { localApi } from '../xixi/api'
import { localDay } from './agenda'
import type { PlannerPage } from '../planner/PlannerWorkspace'
import type { ResponseEffectSettings, ResponsePhase } from '../prototype/responseEffects'
import type { RenderProfile, RenderScene, RenderQuality } from '../prototype/renderProfile'
import { usePreferences, notificationsAllowed } from '../xixi/preferences'
import { useXixiNotice } from '../xixi/useXixiNotice'
import { BlackHoleEntry } from './BlackHoleEntry'
import { FirstRunGuide } from './FirstRunGuide'
import { TimetableImport } from '../planner/TimetableImport'
import { IcsTimetableImport } from '../planner/IcsTimetableImport'
import { ScenarioReceiptDialog } from '../xixi/ScenarioReceiptDialog'
import { HOME_GLASS } from './glass'
import { chatCameraProgress, chatInteractionPhase, CHAT_COLLAPSED_PROGRESS, CHAT_READY_PROGRESS } from './chatMotion'
const Workbench = lazy(() => import('../workbench/Workbench').then(module => ({ default: module.Workbench })))
const LocalSettings = lazy(() => import('../xixi/LocalSettings').then(module => ({ default: module.LocalSettings })))
const PlannerWorkspace = lazy(() => import('../planner/PlannerWorkspace').then(module => ({ default: module.PlannerWorkspace })))
const MobileScheduleWorkspace = lazy(() => import('../../mobile/ui/MobileScheduleWorkspace').then(module => ({ default: module.MobileScheduleWorkspace })))
const OrbitStudio = lazy(() => import('../xixi/OrbitStudio').then(module => ({ default: module.OrbitStudio })))
const FreeTimePanel = lazy(() => import('../xixi/FreeTimePanel').then(module => ({ default: module.FreeTimePanel })))
import './home.css'
import './retained-pages.css'
import './scrollbars.css'
import './theme.css'
import '../ui/card-edges.css'

type Props = {
  readCamera: () => SceneCamera | undefined
  onViewChange: (view: 'panorama' | 'interstellar') => void
  onThemeChange: (night: boolean) => void
  sceneUnavailable: boolean
  onResponseEffect: (settings: ResponseEffectSettings) => void
  onResponsePhase: (phase: ResponsePhase) => void
  onRenderProfile: (profile: RenderProfile, scene: RenderScene, quality?: RenderQuality) => void
}
const DRAFT_KEY = 'astaria-home-draft'
type WorkspacePage = 'home' | 'workbench' | 'settings' | 'companion' | 'free-time' | PlannerPage
function readDraft(key = DRAFT_KEY) { try { return sessionStorage.getItem(key) ?? '' } catch { return '' } }

export function HomeWorkspace({ readCamera, onViewChange, onThemeChange, onResponseEffect, onResponsePhase, onRenderProfile, sceneUnavailable }: Props) {
  const mobile = Boolean(document.documentElement.dataset.mobile)
  const data = useSpatialTasks()
  const now = useLocalTime()
  const today = localDay(now)
  useEffect(() => {
    let current = true
    void localApi<{ operation: { id: string } | null }>('/companion/free-time/ensure', {}).then(result => {
      if (current && result.operation) notifyLocalDataChange()
    }).catch(() => undefined)
    return () => { current = false }
  }, [today])
  const [page, setPage] = useState<WorkspacePage>('home')
  const [showFirstRun, setShowFirstRun] = useState(false)
  const [importingTimetable, setImportingTimetable] = useState(false)
  const [importingIcs, setImportingIcs] = useState(false)
  const [firstRunTheme, setFirstRunTheme] = useState<'dark' | 'light' | null>(null)
  useEffect(() => {
    let mounted = true
    void localApi<{ completed: boolean }>('/onboarding').then(value => {
      if (mounted && !value.completed) setShowFirstRun(true)
    }).catch(() => undefined)
    return () => { mounted = false }
  }, [])
  const [freeTimeMounted, setFreeTimeMounted] = useState(false)
  const [workbenchMounted, setWorkbenchMounted] = useState(false)
  const [scheduleMounted, setScheduleMounted] = useState(false)
  useEffect(() => { if (page === 'workbench') setWorkbenchMounted(true) }, [page])
  useEffect(() => { if (page === 'schedule') setScheduleMounted(true) }, [page])
  useEffect(() => { if (page === 'free-time') setFreeTimeMounted(true) }, [page])
  const appearance = useAppearance()
  const preferences = usePreferences()
  const started = useRef(false)
  useEffect(() => observeKeyboardNavigation(), [])
  const [stringsOpen, setStringsOpen] = useState(false)
  const [stringsPreview, setStringsPreview] = useState(false)
  const [previewDayChanged, setPreviewDayChanged] = useState(false)
  const [previewReturned, setPreviewReturned] = useState(false)
  const stringsOpener = useRef<HTMLElement | null>(null)
  const [stringCovered, setStringCovered] = useState(false)
  const [previewPhase, setPreviewPhase] = useState<ResponsePhase | null>(null)
  const visibleTheme = firstRunTheme ?? appearance.value.theme
  useEffect(() => {
    onThemeChange(visibleTheme === 'dark')
  }, [visibleTheme, onThemeChange])
  const [notification, setNotification] = useState('')
  const proactiveNotice = useXixiNotice(preferences.value, preferences.loaded)
  // Keep notices available until the strings transition has fully closed.
  useEffect(() => { if (!notification || stringsOpen) return; const timer = setTimeout(() => setNotification(''), 12000); return () => clearTimeout(timer) }, [notification, stringsOpen])
  const chat = useXixiConversation(() => { data.retry(); notifyLocalDataChange() }, setNotification)
  useEffect(() => { onResponseEffect(preferences.value.effect) }, [preferences.value.effect, onResponseEffect])
  useEffect(() => { onRenderProfile(preferences.value.render?.profile ?? 'full', page === 'home' ? 'home' : 'workspace', preferences.value.render?.quality) }, [preferences.value.render?.profile, preferences.value.render?.quality, page, onRenderProfile])
  useEffect(() => { onResponsePhase(page === 'settings' ? previewPhase ?? chat.responsePhase : chat.responsePhase) }, [page, previewPhase, chat.responsePhase, onResponsePhase])
  useEffect(() => () => onResponsePhase('idle'), [onResponsePhase])
  useEffect(() => { if (page !== 'settings') setPreviewPhase(null) }, [page])
  useEffect(() => {
    if (!preferences.loaded) return
    const value = preferences.value
    appearance.setValue(current => ({ ...current, theme: value.theme, ...(value.glass === 'soft' ? { blur: 6 } : { blur: 0 }), font: value.density === 'comfortable' ? 14 : 13, gap: value.density === 'comfortable' ? 12 : 8 }))
    if (!started.current) { started.current = true; setPage(value.startupPage === 'companion' ? 'free-time' : value.startupPage) }
  }, [preferences.loaded, preferences.value.theme, preferences.value.glass, preferences.value.density])
  const stopPreview = useCallback(() => setPreviewPhase(null), [])
  const previewEffect = useCallback(() => setPreviewPhase('thinking'), [])
  const changePreviewPhase = useCallback((phase: ResponsePhase) => setPreviewPhase(current => current === null ? null : phase), [])
  // Old scenario receipts lead to the new home for optional plans.
  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ tab?: string; targetId?: string }>).detail
      if (detail?.tab === 'scenarios' && typeof detail.targetId === 'string' && detail.targetId) setReceiptScenarioId(detail.targetId)
      else changePage('free-time')
    }
    window.addEventListener('astaria-open-companion', open)
    return () => window.removeEventListener('astaria-open-companion', open)
  })
  const settingsReturn = useRef<{ page: Exclude<WorkspacePage, 'settings'>; chat: boolean }>({ page: 'home', chat: false })
  const settingsOpen = page === 'settings'
  const [settingsTab, setSettingsTab] = useState<'析熙' | '通知'>('析熙')
  const settingsOpener = useRef<HTMLElement | null>(null)
  const [chatOpen, setChatOpen] = useState(false)
  const [directChatEntry, setDirectChatEntry] = useState(false)
  const [informationActive, setInformationActive] = useState(false)
  const [cameraMissing, setCameraMissing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [clarifyingWish, setClarifyingWish] = useState<Wish | null>(null)
  const [refiningPlan, setRefiningPlan] = useState<Pick<FreeTimeGoal, 'id' | 'title'> | null>(null)
  const [receiptScenarioId, setReceiptScenarioId] = useState<string | null>(null)
  const homeGlass = useMemo(() => ({ transmission: HOME_GLASS.chatTransmission, blur: preferences.value.glass === 'soft' ? 6 : 0, rim: HOME_GLASS.rim, reflection: HOME_GLASS.reflection, shadow: HOME_GLASS.shadow,
    backdropBrightness: mobile && preferences.value.glass === 'clear' && preferences.value.glassTone !== 'dark' ? .92 : 1,
  }), [mobile, preferences.value.glass, preferences.value.glassTone])
  const [draft, setDraft] = useState(() => readDraft())
  const draftKey = clarifyingWish ? `${DRAFT_KEY}:wish:${clarifyingWish.id}` : refiningPlan ? `${DRAFT_KEY}:plan:${refiningPlan.id}` : DRAFT_KEY
  const clarifyWishAction = useRef<(wish: Wish) => void>(() => {})
  const clarifyWish = useCallback((wish: Wish) => clarifyWishAction.current(wish), [])
  const refinePlanAction = useRef<(goal: FreeTimeGoal) => Promise<void>>(async () => {})
  const refinePlan = useCallback((goal: FreeTimeGoal) => { void refinePlanAction.current(goal) }, [])
  const draftRevision = useRef(0)
  const currentHomeDraft = useRef({ key: draftKey, text: draft })
  currentHomeDraft.current = { key: draftKey, text: draft }
  const [inputPulse, setInputPulse] = useState<number | null>(null)
  const inputPulseSequence = useRef(0)
  const [draftWarning, setDraftWarning] = useState('')
  const image = useChatAttachment(data.saving || data.loading || Boolean(data.loadError) || chat.busy || chat.loading)
  const { attachments, setAttachments, removeAttachment, cancelReading } = image
  const captureDraftCompletion = useChatDraftCompletion(draftKey, draft, attachments, draftRevision, () => {
    setDraft(''); setAttachments([]); stopInputPulse()
  })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [layout, setLayout] = useState({ width: innerWidth, height: innerHeight, sceneWidth: innerWidth, sceneHeight: innerHeight, sceneX: 0, sceneY: 0, taskBottom: innerHeight * .43 + 49, chatTop: 52, chatBottom: 40 })
  const root = useRef<HTMLDivElement>(null)
  const nav = useRef<HTMLElement>(null)
  const brand = useRef<HTMLButtonElement>(null)
  const menuList = useRef<HTMLUListElement>(null)
  const current = useRef<HTMLDivElement>(null)
  const currentButton = useRef<HTMLButtonElement>(null)
  const launch = useRef<HTMLButtonElement>(null)
  const morph = useRef<HTMLDivElement>(null)
  const deck = useRef<HTMLDivElement>(null)
  const morphGlass = useRef<GlassGeometryHandle>(null)
  const compose = useRef<HTMLTextAreaElement>(null)
  const submitKeys = useChatSubmitKey(() => compose.current?.form?.requestSubmit())
  const informationToggle = useRef<HTMLButtonElement>(null)
  const menuTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const menuOpenedByHover = useRef(false)
  const focusAfterTransition = useRef(false)
  const taskOpener = useRef<HTMLElement | null>(null)
  const taskFromAgenda = useRef(false)
  const compact = layout.width < 748
  useEffect(() => {
    if (mobile && morph.current && root.current) return attachKeyboardReturn(morph.current, root.current,
      supportsGlassRefraction(navigator.userAgent, preferences.value.render?.glass) ? (width, height, radius) => morphGlass.current?.update(width, height, radius, 1) : undefined)
  }, [mobile, preferences.value.render?.glass])
  const animateSceneUI = useCallback((next: SceneCamera) => {
    const amount = sceneUnavailable || cameraMissing ? Number(chatOpen) : chatCameraProgress(next)
    const endWidth = Math.min(mobile && compact ? Infinity : 340, layout.width - (layout.width <= 600 ? 44 : 68))
    const endTop = mobile ? layout.chatTop : Math.max(84, (layout.height - Math.max(180, Math.min(680, layout.height - 149))) / 2)
    const endHeight = mobile ? Math.max(180, layout.height - endTop - layout.chatBottom) : Math.max(180, Math.min(680, layout.height - 149))
    const startTop = layout.taskBottom + 12
    if (morph.current) {
      const surface = morph.current
      if (mobile) {
        surface.style.setProperty('--home-chat-progress', String(amount))
        surface.style.setProperty('--home-chat-start-top', `${startTop}px`)
        surface.style.setProperty('--home-chat-end-height', `${endHeight}px`)
        surface.style.setProperty('--home-chat-end-top', `${endTop}px`)
      }
      surface.style.top = `${startTop + (endTop - startTop) * amount}px`
      const width = 128 + (endWidth - 128) * amount + (compact ? 0 : endWidth * Math.max(0, (amount - .5) / .5))
      const height = 38 + (endHeight - 38) * amount
      const radius = 19 - 4 * amount
      surface.style.width = `${width}px`
      surface.style.height = `${height}px`
      surface.style.borderRadius = `${radius}px`
      const visibleHeight = mobile && amount >= .99 ? parseFloat(surface.style.getPropertyValue('--home-keyboard-height')) || height : height
      morphGlass.current?.update(width, visibleHeight, radius, amount)
      surface.dataset.progress = amount.toFixed(3)
    }
    if (current.current) { current.current.style.opacity = String(Math.max(0, 1 - amount * 3)); current.current.style.visibility = amount > .6 ? 'hidden' : 'visible' }
    if (launch.current) { launch.current.style.opacity = String(Math.max(0, 1 - amount * 4)); launch.current.style.visibility = amount > .35 ? 'hidden' : 'visible' }
    if (deck.current) { deck.current.style.opacity = String(Math.max(0, Math.min(1, (amount - .45) / .55))); deck.current.style.visibility = amount > .35 ? 'visible' : 'hidden' }
  }, [sceneUnavailable, cameraMissing, chatOpen, layout, compact, mobile])
  // Projection always uses the full scene. BlackHoleEntry translates the final
  // circle into the inset foreground once, for realtime and media alike.
  const camera = useSceneCamera(readCamera, `${page}:${chatOpen}:${stringsOpen}:${layout.width}:${layout.height}`, animateSceneUI, chatInteractionPhase)
  const progress = sceneUnavailable || cameraMissing ? Number(chatOpen) : chatCameraProgress(camera)

  useEffect(() => {
    if (compact && document.activeElement?.closest('.home-agenda')) setInformationActive(true)
  }, [compact])

  const currentTask = useMemo(() => selectCurrentTask(data.tasks), [data.tasks])
  const selectedTask = data.tasks.find(task => task.id === selectedId)

  useEffect(() => {
    let sloganInset = 22
    const measure = () => {
      if (!root.current || !current.current) return
      const box = root.current.getBoundingClientRect()
      const sceneBox = root.current.closest('.p0')?.getBoundingClientRect() ?? box
      const sceneWidth = sceneBox.width, sceneHeight = sceneBox.height
      const sceneX = box.left - sceneBox.left, sceneY = box.top - sceneBox.top
      // Keyboard progress changes only the foreground CSS box, never the
      // scene/camera's layout baseline or the morph's animation target.
      const height = box.height
      const taskBottom = current.current.getBoundingClientRect().bottom - box.top
      const navigation = nav.current?.getBoundingClientRect()
      const wordmark = nav.current?.querySelector('.home-brand-wordmark')?.getBoundingClientRect()
      const slogan = root.current.closest('.p0')?.querySelector('.p0-whisper')?.getBoundingClientRect()
      const chatTop = mobile && navigation ? navigation.bottom - box.top + 8 : 52
      // Balance visible text edges, not the brand's larger invisible touch box.
      const visualGap = wordmark ? chatTop - (wordmark.bottom - box.top) : 20
      // The slogan hides while typing. Its empty box is not a new layout
      // anchor and must not collapse the chat target to its minimum height.
      if (mobile && slogan?.height) sloganInset = box.bottom - slogan.top
      const chatBottom = mobile ? sloganInset + visualGap : 40
      setLayout(previous => previous.width === box.width && previous.height === height && previous.taskBottom === taskBottom
        && previous.sceneWidth === sceneWidth && previous.sceneHeight === sceneHeight && previous.sceneX === sceneX && previous.sceneY === sceneY
        && previous.chatTop === chatTop && previous.chatBottom === chatBottom
        ? previous : { width: box.width, height, sceneWidth, sceneHeight, sceneX, sceneY, taskBottom, chatTop, chatBottom })
    }
    const observer = new ResizeObserver(measure)
    if (root.current) observer.observe(root.current)
    const scene = root.current?.closest('.p0')
    if (scene) observer.observe(scene)
    if (current.current) observer.observe(current.current)
    if (nav.current) observer.observe(nav.current)
    const slogan = root.current?.closest('.p0')?.querySelector('.p0-whisper')
    if (slogan) observer.observe(slogan)
    return () => observer.disconnect()
  }, [mobile])
  useEffect(() => () => clearTimeout(menuTimer.current), [])
  useEffect(() => {
    const list = menuList.current
    if (!list) return
    const updateEdges = () => {
      list.dataset.overflowStart = String(list.scrollLeft > 1)
      list.dataset.overflowEnd = String(list.scrollWidth - list.clientWidth - list.scrollLeft > 1)
    }
    const observer = new ResizeObserver(updateEdges)
    observer.observe(list)
    list.addEventListener('scroll', updateEdges, { passive: true })
    updateEdges()
    return () => { observer.disconnect(); list.removeEventListener('scroll', updateEdges) }
  }, [])
  const stopInputPulse = () => setInputPulse(null)
  const flashInput = () => setInputPulse(++inputPulseSequence.current)
  useEffect(() => { if (!chatOpen || (compact && informationActive)) stopInputPulse() }, [chatOpen, compact, informationActive])
  useEffect(() => {
    if (!menuOpen) { menuOpenedByHover.current = false; return }
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !nav.current?.contains(event.target)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [menuOpen])
  useEffect(() => {
    try { sessionStorage.setItem(draftKey, draft); setDraftWarning('') }
    catch { setDraftWarning(draft ? '草稿暂未保存，离开页面前请复制' : '') }
  }, [draft, draftKey])
  useEffect(() => {
    if (page !== 'home' || !focusAfterTransition.current || (chatOpen ? progress < CHAT_READY_PROGRESS : progress > CHAT_COLLAPSED_PROGRESS)) return
    // Opening a mobile conversation is also a reading action. Only an explicit
    // tap on its input should ask the system to present the software keyboard.
    if (mobile && chatOpen) { focusAfterTransition.current = false; return }
    let frame = 0
    let attempts = 0
    const focus = () => {
      const target = chatOpen ? compose.current : launch.current
      // Removing inert and visibility in an immediate camera change can take an
      // additional style pass. Keep the pending focus until it actually lands.
      target?.focus({ preventScroll: true })
      if (document.activeElement === target) focusAfterTransition.current = false
      else if (++attempts < 8) frame = requestAnimationFrame(focus)
    }
    frame = requestAnimationFrame(focus)
    return () => cancelAnimationFrame(frame)
  }, [page, chatOpen, progress, mobile])

  const changeChat = (open: boolean) => {
    clearTimeout(menuTimer.current)
    setMenuOpen(false)
    if (open === chatOpen) return
    setDirectChatEntry(false)
    if (open) setInformationActive(false)
    focusAfterTransition.current = true
    setCameraMissing(!readCamera())
    // Use the frozen P0 preset. The UI reads its progress; it never steers uniforms.
    onViewChange(open ? 'interstellar' : 'panorama')
    setChatOpen(open)
  }
  const commitPage = (next: WorkspacePage, openChat = false) => {
    if (page === 'settings' && next !== 'settings') stopPreview()
    clearTimeout(menuTimer.current)
    if (next === page) brand.current?.focus({ preventScroll: true })
    setMenuOpen(false)
    setSelectedId(null)
    setDirectChatEntry(next === 'home' && openChat && page !== 'home')
    setPage(next)
    if (next !== 'home') {
      focusAfterTransition.current = false
      setChatOpen(false)
      onViewChange('panorama')
    } else {
      focusAfterTransition.current = true
      setCameraMissing(!readCamera())
      setChatOpen(openChat)
      setInformationActive(false)
      onViewChange(openChat ? 'interstellar' : 'panorama')
    }
  }
  const changePage = (next: WorkspacePage, openChat = false) => {
    const destination = next === 'companion' ? 'free-time' : next
    if (destination === 'free-time') setFreeTimeMounted(true)
    commitPage(destination, openChat)
  }
  useEffect(() => {
    const nativeMenu = (event: Event) => {
      if (showFirstRun || stringsOpen || document.querySelector('dialog[open]')) {
        setNotification('请先关闭当前面板'); return
      }
      const action = (event as CustomEvent<string>).detail
      if (action === 'new-conversation') {
        if (chat.busy) { setNotification('析熙还在处理当前对话'); return }
        void chat.newTopic().then(created => { if (created) changePage('home', true) })
      } else if (action === 'toggle-chat') changePage('home', !(page === 'home' && chatOpen))
      else if (['home', 'workbench', 'schedule', 'free-time', 'settings'].includes(action)) changePage(action as WorkspacePage)
    }
    window.addEventListener('astaria-native-menu', nativeMenu)
    return () => window.removeEventListener('astaria-native-menu', nativeMenu)
  })
  const openStrings = useCallback((preview = false) => {
    if (showFirstRun && !preview) return
    // Both entry surfaces already show the panorama. Preserve its actual
    // camera position rather than starting a second preset transition.
    focusAfterTransition.current = false
    clearTimeout(menuTimer.current)
    stringsOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setMenuOpen(false); setStringsPreview(preview); setStringCovered(true); setStringsOpen(true)
  }, [showFirstRun])
  const closeStrings = useCallback(() => {
    if (stringsPreview) setPreviewReturned(true)
    setStringsPreview(false)
    setStringsOpen(false); setStringCovered(false)
    // The dialog unmounts before its original homepage control leaves inert.
    requestAnimationFrame(() => {
      const opener = stringsOpener.current
      if (opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true })
    })
  }, [stringsPreview])
  const freeTimeChanged = useCallback(() => { data.retry(); void chat.refresh() }, [data.retry, chat.refresh])
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || selectedId || settingsOpen) return
      if (menuOpen) { event.preventDefault(); brand.current?.focus(); setMenuOpen(false) }
      else if (page === 'home' && chatOpen) { event.preventDefault(); changeChat(false) }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  })
  clarifyWishAction.current = (wish: Wish) => {
    draftRevision.current += 1
    setRefiningPlan(null)
    setClarifyingWish(wish)
    changePage('home', true)
    setDraft(readDraft(`${DRAFT_KEY}:wish:${wish.id}`) || `想把「${wish.content}」这份心愿聊清楚。先帮我想清楚从哪里开始，还没决定安排时间。`)
  }
  refinePlanAction.current = async (goal: FreeTimeGoal) => {
    if (chat.busy || chat.loading) { setNotification('析熙正在处理上一件事，请稍后再细化计划'); return }
    const revision = ++draftRevision.current
    setClarifyingWish(null)
    setRefiningPlan({ id: goal.id, title: goal.title })
    const planDraftKey = `${DRAFT_KEY}:plan:${goal.id}`
    const savedPlanDraft = readDraft(planDraftKey)
    setDraft(savedPlanDraft)
    let insertedFallback = false
    changePage('home', true)
    const sent = `帮我细化「${goal.title}」这份已保存的长期计划，把每周要做的事补充得更具体，更新到原计划里，保留已有进度。${goal.status === 'paused' ? '计划继续保持暂停，先不安排时间。' : '只安排当前阶段，后面的周计划先保留，不要重复创建目标。'}`
    const accepted = await chat.send(sent, { page: 'home', freeTimeGoalId: goal.id, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }, undefined, undefined, () => {
      // Only the fallback inserted after an uncertain automatic request belongs
      // to this send. A user's saved plan draft and attachments remain theirs.
      if (!insertedFallback || revision !== draftRevision.current || currentHomeDraft.current.key !== planDraftKey || currentHomeDraft.current.text !== sent) return
      setDraft('')
      try { if (sessionStorage.getItem(planDraftKey) === sent) sessionStorage.removeItem(planDraftKey) } catch { /* In-memory draft still clears. */ }
    })
    // A failed preflight has no outgoing chat message yet. Retain a retryable
    // request with the same goal context without replacing an edited draft.
    if (!accepted && revision === draftRevision.current && !savedPlanDraft.trim()) { insertedFallback = true; setDraft(sent) }
  }
  const endClarification = (returnToWishes = false) => {
    draftRevision.current += 1
    setClarifyingWish(null)
    setRefiningPlan(null)
    setDraft(readDraft())
    if (returnToWishes) changePage('free-time')
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (image.isReading() || (!draft.trim() && !attachments.length) || data.saving || data.loading || data.loadError || chat.busy) return
    const sent = draft
    const accepted = await chat.send(sent, { page: 'home', ...(clarifyingWish ? { wishId: clarifyingWish.id } : {}), ...(refiningPlan ? { freeTimeGoalId: refiningPlan.id } : {}), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }, attachments.length ? attachments : undefined, undefined, captureDraftCompletion())
    if (accepted) {
      compose.current?.focus({ preventScroll: true })
    }
  }
  const restoreDraft = (text: string, restored?: ChatAttachment[]) => {
    draftRevision.current += 1
    setDraft(value => restoreWithdrawnDraft(value, text))
    setAttachments(restored ?? [])
    requestAnimationFrame(() => {
      compose.current?.focus({ preventScroll: true })
      if (compose.current) compose.current.setSelectionRange(compose.current.value.length, compose.current.value.length)
    })
  }
  const openSettings = () => {
    setSettingsTab('析熙')
    if (page === 'settings') { setMenuOpen(false); return }
    settingsReturn.current = { page, chat: chatOpen }
    settingsOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    clearTimeout(menuTimer.current)
    setMenuOpen(false)
    changePage('settings')
  }
  const closeSettings = () => {
    stopPreview()
    changePage(settingsReturn.current.page, settingsReturn.current.chat)
    requestAnimationFrame(() => {
      const previous = settingsOpener.current
      const fallback = page === 'home' && chatOpen ? compose.current : brand.current
      ;(previous?.isConnected && !previous.closest('[inert]') ? previous : fallback)?.focus({ preventScroll: true })
    })
  }
  const openTask = (id: string) => {
    taskOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    taskFromAgenda.current = Boolean(taskOpener.current?.closest('.home-agenda'))
    setSelectedId(id)
  }
  const closeTask = () => {
    setSelectedId(null)
    requestAnimationFrame(() => {
      const previous = taskOpener.current
      const fallback = chatOpen ? taskFromAgenda.current
        ? compact && !informationActive ? informationToggle.current : root.current?.querySelector<HTMLElement>('.home-agenda-scroll')
        : compose.current : currentButton.current
      ;(previous?.isConnected && !previous.closest('[inert]') ? previous : fallback)?.focus({ preventScroll: true })
    })
  }
  const startTop = layout.taskBottom + 12
  const endWidth = Math.min(mobile && compact ? Infinity : 340, layout.width - (layout.width <= 600 ? 44 : 68))
  const endTop = mobile ? layout.chatTop : Math.max(84, (layout.height - Math.max(180, Math.min(680, layout.height - 149))) / 2)
  const endHeight = mobile ? Math.max(180, layout.height - endTop - layout.chatBottom) : Math.max(180, Math.min(680, layout.height - 149))
  const width = 128 + (endWidth - 128) * progress
  // Extend only the UI surface, reading the existing camera transition.
  const extendedWidth = width + (compact ? 0 : endWidth * Math.max(0, (progress - .5) / .5))
  const height = 38 + (endHeight - 38) * progress
  const radius = 19 + (15 - 19) * progress
  const chatVisible = progress > .35

  return <GlassRenderingContext.Provider value={preferences.value.render?.glass ?? 'auto'}><div ref={root} className="home-workspace" data-spatial-ui data-import-open={importingTimetable || importingIcs} data-strings-open={stringsOpen} data-string-covered={stringCovered} data-theme={visibleTheme} data-glass-tone={preferences.value.glassTone ?? 'light'} data-chat-open={chatOpen} data-page={page} data-grid={preferences.value.grid} data-card-edges={preferences.value.cardEdges ?? 'both'} data-motion={preferences.value.effect.motion} data-effect-preview={previewPhase !== null}>
    {mobile && <div className="mobile-workspace-scene" aria-hidden="true" />}
    <ChatImageDropProvider blocked={showFirstRun || stringsOpen || settingsOpen || previewPhase !== null || Boolean(selectedId) || Boolean(receiptScenarioId) || chat.busy || chat.loading || data.saving || data.loading || Boolean(data.loadError)}
      onBlocked={() => setNotification('请先结束当前操作，再添加图片或文档')}
      onFiles={files => { draftRevision.current += 1; changePage('home', true); void image.selectFiles(files) }}>
    <nav ref={nav} className="home-nav" aria-label="ASTaria 导航" data-menu-open={menuOpen} inert={previewPhase !== null || stringsOpen} aria-hidden={previewPhase !== null || stringsOpen}
      onPointerEnter={event => { if (!mobile && event.pointerType !== 'touch') { clearTimeout(menuTimer.current); menuOpenedByHover.current = !menuOpen; setMenuOpen(true) } }}
      onPointerLeave={() => { if (!mobile) menuTimer.current = setTimeout(() => { if (!nav.current?.contains(document.activeElement)) setMenuOpen(false) }, 180) }}
      onFocus={() => clearTimeout(menuTimer.current)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false) }}>
      <button ref={brand} className="home-brand" aria-expanded={menuOpen} aria-controls="home-menu" aria-label="ASTaria 导航" onKeyDown={event => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowDown') return
        event.preventDefault()
        menuOpenedByHover.current = false
        setMenuOpen(true)
        requestAnimationFrame(() => menuList.current?.querySelector('button')?.focus({ preventScroll: true }))
      }} onClick={event => {
        // The pointer opens a hover preview before its first click reaches us.
        // Keep that first click open; subsequent clicks and keyboard activation toggle.
        const keepOpen = !mobile && event.detail > 0 && menuOpenedByHover.current
        menuOpenedByHover.current = false
        setMenuOpen(open => keepOpen || !open)
      }}>
        <span className="home-brand-wordmark" aria-hidden="true">AST<span>aria</span></span>
        <span className="home-brand-mark" aria-hidden="true">A</span>
        <svg className="home-nav-hint" viewBox="0 0 10 10" aria-hidden="true"><path d="m3.5 2 3 3-3 3" /></svg>
      </button>
      <div id="home-menu" className="home-menu" data-open={menuOpen} inert={!menuOpen} aria-hidden={!menuOpen}>
        <GlassSamplingContext.Provider value={menuOpen}><MeasuredGlassSurface radius={13} settleResize material={homeGlass} /></GlassSamplingContext.Provider>
        <ul ref={menuList} className="home-menu-list" onFocusCapture={event => {
          const list = event.currentTarget, target = event.target as HTMLElement
          const listBox = list.getBoundingClientRect(), targetBox = target.getBoundingClientRect()
          if (targetBox.left < listBox.left + 12) list.scrollLeft -= listBox.left + 12 - targetBox.left
          else if (targetBox.right > listBox.right - 12) list.scrollLeft += targetBox.right - listBox.right + 12
        }} onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          const items = Array.from(event.currentTarget.querySelectorAll('button'))
          const currentIndex = items.indexOf(event.target as HTMLButtonElement)
          if (currentIndex < 0) return
          event.preventDefault()
          const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (currentIndex + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
          items[nextIndex]?.focus({ preventScroll: true })
        }}>
          <li><button aria-current={page === 'home' ? 'page' : undefined} onClick={() => changePage('home')}>首页</button></li>
          <li><button aria-current={page === 'workbench' ? 'page' : undefined} onClick={() => changePage('workbench')}>工作台</button></li>
          <li><button aria-current={page === 'schedule' ? 'page' : undefined} onClick={() => changePage('schedule')}>日程</button></li>
          <li><button aria-current={page === 'free-time' ? 'page' : undefined} onClick={() => changePage('free-time')}>余时</button></li>
          <li><button aria-current={page === 'settings' ? 'page' : undefined} onClick={openSettings}>设置</button></li>
        </ul>
      </div>
    </nav>
    <HomeStatus now={now} showClock={!sceneUnavailable && !mobile} showNotification={!stringsOpen} notification={notificationsAllowed(preferences.value.notifications, now) ? notification || proactiveNotice : notification || '免打扰 · 变更记录已保留'} onNotification={() => {
      if (proactiveNotice.startsWith('有未读变更') || notification) { openSettings(); setSettingsTab('通知') }
      else changePage('free-time')
    }} />

    <GlassSamplingContext.Provider value={page === 'home' && previewPhase === null && !stringCovered}>
    <div className="home-scene-ui" inert={page !== 'home' || stringsOpen} aria-hidden={page !== 'home' || stringCovered}>
    <BlackHoleEntry
      camera={camera}
      width={layout.sceneWidth}
      height={layout.sceneHeight}
      origin={{ x: layout.sceneX, y: layout.sceneY }}
      visible={page === 'home' && !showFirstRun && !chatOpen && !stringCovered && !stringsOpen && !sceneUnavailable && !camera.cameraTransition && progress < .08}
      onEnter={() => openStrings()}
    />
    <div ref={current} className="home-current" data-direct-chat={directChatEntry} style={{ opacity: Math.max(0, 1 - progress * 3), visibility: progress > .6 ? 'hidden' : 'visible' }} inert={chatOpen}>
      <span>当前任务</span>
      <button ref={currentButton} className="home-current-title" onClick={() => data.loadError ? data.retry() : currentTask ? openTask(currentTask.id) : changeChat(true)}
        disabled={data.loading} aria-label={currentTask && !data.loadError ? `${currentTask.title}，${STATUS_LABELS[currentTask.status]}，打开任务详情` : undefined}>
        {data.loading ? '正在读取事项' : data.loadError ? '读取失败，点击重试' : currentTask?.title ?? '今天还没有事项'}
      </button>
    </div>

    <div ref={morph} className="home-morph" style={{ top: startTop + (endTop - startTop) * progress, width: extendedWidth, height, borderRadius: radius,
      '--home-chat-progress': progress, '--home-chat-start-top': `${startTop}px`,
      '--home-chat-end-top': `${endTop}px`, '--home-chat-end-height': `${endHeight}px` } as CSSProperties} data-progress={progress.toFixed(3)} data-chat-glass={preferences.value.glass} data-compact={compact} data-information-active={informationActive}>
      <GlassSurface geometryRef={morphGlass} width={Math.round(extendedWidth)} height={Math.round(height)} radius={radius} progress={progress} material={homeGlass} />
      <button ref={launch} className="home-launch" data-direct-chat={directChatEntry} onClick={() => changeChat(true)} aria-expanded={chatOpen} aria-controls="home-xixi"
        style={{ opacity: Math.max(0, 1 - progress * 4), visibility: progress > .35 ? 'hidden' : 'visible' }} disabled={chatOpen}>交给析熙</button>
      <div ref={deck} className="home-deck" style={{ opacity: Math.max(0, Math.min(1, (progress - .45) / .55)), visibility: chatVisible ? 'visible' : 'hidden' }}>
      <div className="home-pane-track" style={{ width: endWidth * 2, transform: `translateX(${compact && informationActive ? -endWidth : 0}px)` }}>
      <HomeDeadlinePicker active={page === 'home' && chatOpen} conversationId={chat.conversation?.conversationId}
        onOpen={() => { if (compact) setInformationActive(true) }} onClose={() => setInformationActive(false)}>
      <section id="home-xixi" className="home-xixi" aria-label="析熙" inert={!chatOpen || progress < CHAT_READY_PROGRESS || (compact && informationActive)} aria-hidden={!chatOpen || (compact && informationActive)}>
        <header><div className="home-chat-title">
          <button className="home-collapse" onClick={() => changeChat(false)} aria-label="收起析熙" title="收起析熙">
            <svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="6" /><path d="m5 5 4 4m0-4-4 4" /></svg>
          </button>
          <strong>析熙</strong>
        </div><div className="xixi-header-actions"><ConversationMenu chat={chat} />{compact && <button ref={informationToggle} className="home-information-toggle" onClick={() => setInformationActive(true)} aria-controls="home-agenda">日程 →</button>}</div></header>
        <ConversationLog chat={chat} active={page === 'home' && chatOpen && progress >= CHAT_READY_PROGRESS && (!compact || !informationActive)} onSettings={openSettings}
          context={{ page: 'home', ...(clarifyingWish ? { wishId: clarifyingWish.id } : {}), ...(refiningPlan ? { freeTimeGoalId: refiningPlan.id } : {}), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }} onSent={() => {}} onRetracted={restoreDraft} />
        <form onSubmit={event => void submit(event)}>
          <label className="p0-sr-only" htmlFor="home-compose">写下你的事情，发送给析熙</label>
          <div className="home-input-shell" data-pulsing={inputPulse !== null}>
          {inputPulse !== null && <span key={inputPulse} className="home-input-flash" aria-hidden="true" onAnimationEnd={event => {
            if (event.target === event.currentTarget) setInputPulse(current => current === inputPulse ? null : current)
          }}>
            <span className="home-input-glow" />
            <span className="home-input-rim" />
          </span>}
          {clarifyingWish && <div className="home-clarifying-wish"><span>正在聊：{clarifyingWish.content}</span><div><button className="xixi-text-button" type="button" onClick={() => endClarification(true)}>回心愿清单</button><button className="xixi-text-button" type="button" onClick={() => endClarification()}>结束澄清</button></div></div>}
          {refiningPlan && <div className="home-clarifying-wish"><span>正在细化：{refiningPlan.title}</span><div><button className="xixi-text-button" type="button" onClick={() => endClarification(true)}>回长期计划</button><button className="xixi-text-button" type="button" onClick={() => endClarification()}>结束细化</button></div></div>}
          <textarea ref={compose} id="home-compose" placeholder="写下你的事情" rows={2} maxLength={4000} value={draft} disabled={data.saving || chat.busy}
            onChange={event => {
              const value = event.target.value
              draftRevision.current += 1
              const inputType = (event.nativeEvent as InputEvent).inputType
              if (value !== draft && (inputType ? inputType.startsWith('insert') : value.length > draft.length)) flashInput()
              setDraft(value)
            }} onBlur={stopInputPulse} {...submitKeys} />
          </div>
          <ChatAttachmentPreview attachments={attachments} error={image.error} reading={image.reading} readingLabel={image.readingLabel} onRemove={index => { draftRevision.current += 1; removeAttachment(index) }} onCancelReading={() => { draftRevision.current += 1; cancelReading() }} disabled={data.saving || chat.busy} />
          <div className="home-compose-actions"><div className="xixi-compose-tools"><ContextMeter key={chat.conversation?.conversationId} chat={chat} /></div><div className="xixi-send-actions">
            <ChatAttachmentPicker id="home-image-upload" onFiles={files => { draftRevision.current += 1; void image.selectFiles(files) }} disabled={data.saving || data.loading || Boolean(data.loadError) || chat.busy || chat.loading} />
            <button className="home-capture" type="submit" disabled={image.reading || data.saving || data.loading || Boolean(data.loadError) || chat.busy || chat.loading || (!draft.trim() && !attachments.length)}>{chat.sending ? '正在想' : '发给析熙'}</button>
          </div></div>
          {chat.error && <p className="xixi-send-error" role="alert">{chat.error}{!chat.status?.configured && <button type="button" className="xixi-text-button" onClick={openSettings}>打开设置</button>}</p>}
          {chat.waitingNotice && <p className="xixi-delivery" role="status">{chat.waitingNotice}</p>}
          {(draftWarning || data.loadError) && <p className="home-form-error" role="alert">{draftWarning || data.loadError}{data.loadError && <button type="button" onClick={data.retry}>重试读取</button>}</p>}
        </form>
      </section>
      <HomeAgenda tasks={data.tasks} now={now} loading={data.loading} error={data.loadError}
        active={page === 'home' && chatOpen && progress >= CHAT_READY_PROGRESS && (!compact || informationActive)} compact={compact}
        onRetry={data.retry} onTask={openTask} onChat={() => {
          setInformationActive(false)
          requestAnimationFrame(() => informationToggle.current?.focus({ preventScroll: true }))
        }} />
      </HomeDeadlinePicker>
      </div>
      </div>
    </div>
    </div>
    </GlassSamplingContext.Provider>
    <Suspense fallback={null}>{(!mobile || workbenchMounted || page === 'workbench') && <Workbench active={page === 'workbench'} appearance={appearance} data={data} now={now} onCapture={() => changePage('home', true)} onNotice={setNotification} chat={chat} onSettings={openSettings} />}</Suspense>
    <Suspense fallback={null}>{mobile ? (scheduleMounted || page === 'schedule') && <MobileScheduleWorkspace active={page === 'schedule'} tasks={data.tasks} now={now} preferences={preferences.value} onRefresh={data.retry} onChat={text => {
      draftRevision.current += 1; setDraft(value => value.trim() ? `${value}\n${text}` : text); changePage('home', true)
    }} /> : <PlannerWorkspace active={page === 'schedule'} tasks={data.tasks} tasksLoading={data.loading} tasksError={data.loadError} now={now} appearance={appearance} onNotice={setNotification} onRefresh={data.retry} />}</Suspense>
    <Suspense fallback={null}>{(freeTimeMounted || page === 'free-time') && <FreeTimePanel onClarifyWish={clarifyWish} onRefinePlan={refinePlan} active={page === 'free-time' && !stringCovered} today={today} theme={preferences.value.theme} grid={preferences.value.grid} glass={preferences.value.glass} onOpenStrings={() => openStrings()} stringsEnabled={!showFirstRun} onChanged={freeTimeChanged} onNotice={setNotification} />}</Suspense>
    <Suspense fallback={null}>{settingsOpen && <LocalSettings initialTab={settingsTab} onClose={closeSettings} onSaved={chat.refreshStatus} onPreviewEffect={previewEffect} onPreviewPhaseChange={changePreviewPhase} onStopPreview={stopPreview} previewPhase={previewPhase} />}</Suspense>
    <Suspense fallback={null}>{stringsOpen && <OrbitStudio preview={stringsPreview} onPreviewDayChange={() => setPreviewDayChanged(true)} onReveal={() => setStringCovered(false)} onClose={closeStrings} onSaved={message => { data.retry(); void chat.refresh(); setNotification(message) }} />}</Suspense>
    {showFirstRun && preferences.loaded && <FirstRunGuide preferences={preferences.value} previewOpen={stringsPreview || importingTimetable || importingIcs || settingsOpen} previewComplete={previewReturned && previewDayChanged} onStartHorizon={() => { setPreviewReturned(false); setPreviewDayChanged(false); openStrings(true) }} onImportTimetable={() => setImportingTimetable(true)} onImportIcs={() => setImportingIcs(true)} onOpenModelSettings={openSettings} onPreviewThemeChange={setFirstRunTheme} onTourPageChange={next => changePage(next)} onDone={() => { setShowFirstRun(false); void chat.refreshStatus() }} />}
    {importingTimetable && <TimetableImport onClose={() => setImportingTimetable(false)} onSaved={(_state, operation) => { notifyLocalDataChange(); data.retry(); setNotification(operation?.undoneAt ? '已撤销本次课表导入' : '课表已导入，可继续快捷设置') }} />}
    {importingIcs && <IcsTimetableImport onClose={() => setImportingIcs(false)} onSaved={() => { notifyLocalDataChange(); data.retry(); setNotification('ICS 课程已导入，可继续快捷设置') }} />}
    {selectedId && <TaskDialog task={selectedTask} saving={data.saving} onClose={closeTask} onStatus={data.setStatus} />}
    {receiptScenarioId && <ScenarioReceiptDialog scenarioId={receiptScenarioId} tasks={data.tasks} tasksLoading={data.loading} tasksError={data.loadError} onChanged={freeTimeChanged} onClose={() => setReceiptScenarioId(null)} onNotice={setNotification} />}
  </ChatImageDropProvider></div></GlassRenderingContext.Provider>
}

function TaskDialog({ task, saving, onClose, onStatus }: {
  task: Task | undefined; saving: boolean; onClose: () => void; onStatus: (id: string, status: TaskStatus) => Promise<Task>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const { value: preferences } = usePreferences()
  const latestClose = useRef(onClose)
  latestClose.current = onClose
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => { element.close() }
  }, [])
  useLayoutEffect(() => {
    if (closing && dialog.current) return glassOverlayExit(dialog.current, () => latestClose.current())
  }, [closing])
  const requestClose = () => {
    if (saving || closingRef.current) return
    closingRef.current = true
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { onClose(); return }
    setClosing(true)
  }
  return <GlassRenderingContext.Provider value={preferences.render.glass}><GlassSamplingContext.Provider value><dialog ref={dialog} className="home-task-dialog home-task-detail-glass" data-theme={preferences.theme} data-layered-exit="true" data-reduced-motion={preferences.effect.motion === 'reduced'} data-closing={closing} aria-labelledby="home-task-heading" onCancel={event => { event.preventDefault(); requestClose() }} onKeyDown={event => event.stopPropagation()}>
    <FloatingGlassSurface radius={19} material={{ transmission: HOME_GLASS.pillTransmission, blur: preferences.glass === 'soft' ? 6 : HOME_GLASS.blur, rim: HOME_GLASS.rim, shadow: HOME_GLASS.shadow, reflection: HOME_GLASS.reflection }} />
    <div className="home-task-content" inert={closing}>
    <header><h2 id="home-task-heading">任务详情</h2><button className="home-task-close" type="button" onClick={requestClose} disabled={saving || closing} aria-label="关闭任务详情"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7m0-7-7 7" /></svg></button></header>
    {task ? <>
      <p className="home-task-title">{task.title}</p>
      {task.notes && <p className="home-task-notes">{task.notes}</p>}
      <p className="home-task-meta">{readableDate(task.due)}</p>
      <div className="home-task-status" role="group" aria-label="任务状态">{(['todo', 'doing', 'done', 'dropped'] as const).map(status => <button key={status} data-status={status} data-task-status={status} aria-pressed={task.status === status} disabled={saving || closing} onClick={async () => {
        if (task.status === status) return
        setError(''); try { await onStatus(task.id, status) } catch (reason) { setError(reason instanceof Error ? reason.message : '状态保存失败，请重试') }
      }}>{STATUS_LABELS[status]}</button>)}</div>
      <p className="p0-sr-only" role="status">{STATUS_LABELS[task.status]}</p>
    </> : <p>这条事项已不在本地记录中</p>}
    {error && <p className="home-form-error" role="alert">{error}</p>}
    </div>
  </dialog></GlassSamplingContext.Provider></GlassRenderingContext.Provider>
}
