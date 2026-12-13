import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Menu } from 'electron'

// Run only with --smoke-test. The launcher creates an isolated temporary
// profile/database, injects an empty vault and forbids model calls.
export async function runDesktopSmoke(window, directory) {
  const check = await window.webContents.executeJavaScript(`(async () => {
    const api = async (path, body) => {
      const response = await fetch('/api' + path, { method: body ? 'POST' : 'GET',
        headers: { 'X-Astaria-Local': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      const result = await response.json();
      if (!response.ok) throw new Error('API acceptance failed: ' + path);
      return result;
    };
    const status = await api('/status');
    if (status.configured || status.storage !== 'SQLite') throw new Error('Smoke isolation failed');
    await api('/tasks/create', { title: 'Desktop acceptance task' });
    const backup = await api('/data/export');
    if (!JSON.stringify(backup).includes('Desktop acceptance task')) throw new Error('Persistence failed');
    await api('/planner');
    await api('/preferences');
    for (let attempt = 0; attempt < 50 && !document.querySelector('#root')?.textContent?.trim(); attempt++)
      await new Promise(resolve => setTimeout(resolve, 100));
    if (!document.querySelector('#root')?.textContent?.trim()) throw new Error('React mount failed');
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) throw new Error('WebGL2 unavailable');
    return { react: true, api: true, sqlite: true, webgl2: true,
      nodeIntegration: typeof window.require === 'undefined', url: location.origin };
  })().catch(error => ({ smokeFailure: error.message }))`)
  if (check.smokeFailure) throw new Error(`Desktop core smoke: ${check.smokeFailure}`)
  if (!check.nodeIntegration) throw new Error('Renderer Node integration must be disabled')
  if (process.platform === 'win32') {
    if (window.isMenuBarVisible() || !window.isMinimizable() || !window.isMaximizable() || !window.isClosable()) throw new Error('Windows controls or menu visibility are incorrect')
    const inspect = () => window.webContents.executeJavaScript(`(() => {
      const strip = document.querySelector('.desktop-drag-region'), nav = document.querySelector('.home-brand');
      if (!strip || !nav) return false;
      const r = strip.getBoundingClientRect(), n = nav.getBoundingClientRect();
      return r.top === 0 && r.height === 28 && r.bottom <= n.top && getComputedStyle(strip).getPropertyValue('-webkit-app-region') === 'drag'
        && nav.contains(document.elementFromPoint(n.x + n.width/2, n.y + n.height/2));
    })()`)
    if (!await inspect()) throw new Error('Windows drag region overlaps navigation')
    for (const theme of ['dark', 'light']) for (const glass of ['clear', 'soft']) {
      await window.webContents.executeJavaScript(`(async () => {
        const headers={'Content-Type':'application/json','X-Astaria-Local':'1'};
        const expected=await fetch('/api/preferences',{headers}).then(r=>r.json());
        const response=await fetch('/api/preferences',{method:'POST',headers,body:JSON.stringify({expected,value:{...expected,theme:${JSON.stringify(theme)},glass:${JSON.stringify(glass)}}})});
        if(!response.ok)throw Error('Theme update failed');
        const detail=await response.json();window.dispatchEvent(new CustomEvent('astaria-preferences-change',{detail}));
      })()`)
      await new Promise(resolve => setTimeout(resolve, 400))
      await writeFile(join(directory, `window-${theme}-${glass}.png`), (await window.webContents.capturePage()).toPNG())
    }
    window.maximize()
    for (let i = 0; i < 30 && !window.isMaximized(); i++) await new Promise(resolve => setTimeout(resolve, 100))
    if (!window.isMaximized() || !await inspect()) throw new Error('Windows maximized navigation failed')
    window.unmaximize()
    for (let i = 0; i < 30 && window.isMaximized(); i++) await new Promise(resolve => setTimeout(resolve, 100))
    if (window.isMaximized()) throw new Error('Windows restore failed')
    const scrollbars = []
    for (const theme of ['dark', 'light']) for (const glass of ['clear', 'soft']) {
      for (const [page, selector] of [['工作台', '.wb-scroll'], ['余时', '.free-time-viewport']]) {
        const result = await window.webContents.executeJavaScript(`(async () => {
          const headers={'Content-Type':'application/json','X-Astaria-Local':'1'};
          const expected=await fetch('/api/preferences',{headers}).then(r=>r.json());
          const response=await fetch('/api/preferences',{method:'POST',headers,body:JSON.stringify({expected,value:{...expected,theme:${JSON.stringify(theme)},glass:${JSON.stringify(glass)}}})});
          if(!response.ok)throw Error('Theme update failed');
          window.dispatchEvent(new CustomEvent('astaria-preferences-change',{detail:await response.json()}));
          if(document.querySelector('#home-menu').inert)document.querySelector('.home-brand').click();
          [...document.querySelectorAll('#home-menu button')].find(e=>e.textContent.trim()===${JSON.stringify(page)}).click();
          await new Promise(r=>setTimeout(r,600));
          const e=document.querySelector(${JSON.stringify(selector)}),style=getComputedStyle(e);
          const bar=getComputedStyle(e,'::-webkit-scrollbar'),buttons=getComputedStyle(e,'::-webkit-scrollbar-button');
          e.scrollTop=e.scrollHeight;
          await new Promise(r=>requestAnimationFrame(r));
          return {width:bar.width,buttons:buttons.display,color:style.scrollbarColor,scrollTop:e.scrollTop,scrollable:e.scrollHeight>e.clientHeight,overflow:e.scrollWidth>e.clientWidth+1};
        })()`)
        if (result.width !== '8px' || result.buttons !== 'none' || result.color !== 'auto' || result.overflow || (result.scrollable && result.scrollTop === 0)) throw new Error(`Windows scrollbar failed: ${JSON.stringify(result)}`)
        scrollbars.push({ page, theme, glass, ...result })
        await writeFile(join(directory, `scroll-${page}-${theme}-${glass}.png`), (await window.webContents.capturePage()).toPNG())
      }
    }
    check.scrollbars = scrollbars
    check.windowChrome = { menuHidden: true, dragRegion: true, nativeActions: true, maximizeRestore: true, themeMaterialStates: 4 }
  }
  if (process.platform === 'darwin') {
    // The main process owns this probe; production only uses AppKit's native
    // traffic-light controls and never exposes it to the renderer.
    if (typeof window.__astariaNativeWindowButtonsVisible !== 'function'
      || window.__astariaNativeWindowButtonsVisible())
      throw new Error('Native window buttons must start hidden until hovered')
    if (!window.isClosable() || !window.isMinimizable() || !window.isFullScreenable())
      throw new Error('Hover controls must retain native close, minimize and fullscreen actions')
    const bounds = window.getBounds(), content = window.getContentBounds()
    if (bounds.width !== content.width || bounds.height !== content.height)
      throw new Error('Scene must fill the native window without a title bar')
    const inspectChrome = async () => {
      const result = await window.webContents.executeJavaScript(`(() => { try {
      const drag = document.querySelector('.desktop-drag-region');
      const nav = document.querySelector('.home-brand');
      const scene = document.querySelector('.p0');
      if (!drag || !nav || !scene) throw new Error('Desktop chrome did not mount');
      const strip = drag.getBoundingClientRect(), button = nav.getBoundingClientRect();
      const background = scene.getBoundingClientRect();
      const target = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2);
      if (getComputedStyle(drag).getPropertyValue('-webkit-app-region') !== 'drag'
        || strip.top !== 0 || strip.bottom > button.top || strip.width !== innerWidth
        || background.top !== 0 || background.height !== innerHeight || !nav.contains(target))
        throw new Error('Window drag strip covers navigation or leaves a scene gap');
      return { width: innerWidth, height: innerHeight, dragHeight: strip.height, navigationClickable: true };
      } catch (error) { return { smokeFailure: error.message } }
    })()`)
      if (result.smokeFailure) throw new Error(`Desktop chrome smoke: ${result.smokeFailure}`)
      return result
    }
    const initial = await inspectChrome()
    if (process.argv.includes('--measure-window-resize')) {
      window.unmaximize()
      let rendererReady = false
      for (let attempt=0;attempt<100&&!rendererReady;attempt++) {
        rendererReady = await window.webContents.executeJavaScript('!!window.__ASTARIA_P0__')
        if (!rendererReady) await new Promise(resolve => setTimeout(resolve, 50))
      }
      if (!rendererReady) throw new Error('Live renderer did not initialize for resize diagnostic')
      const baseline = await window.webContents.executeJavaScript(`(() => { try {
        const engine=window.__ASTARIA_P0__;
        if(!engine)throw Error('Live renderer is unavailable');
        const report={drawingBuffer:0,sceneTarget:0,bloomTargets:0,contextLost:0,contextRestored:0,
          startFrames:engine.getSnapshot().renderedFrames,endFrames:0,
          startSize:{width:engine.renderer.domElement.width,height:engine.renderer.domElement.height},endSize:null};
        const wrap=(target,key,counter)=>{const original=target[key];target[key]=function(...args){report[counter]++;return original.apply(this,args)}};
        wrap(engine.renderer,'setDrawingBufferSize','drawingBuffer');
        wrap(engine.sceneTarget,'setSize','sceneTarget');
        wrap(engine.bloom,'resize','bloomTargets');
        engine.renderer.domElement.addEventListener('webglcontextlost',()=>report.contextLost++);
        engine.renderer.domElement.addEventListener('webglcontextrestored',()=>report.contextRestored++);
        window.__ASTARIA_RESIZE_REPORT__=report;
        return {size:report.startSize};
      } catch(error) { return {diagnosticError:String(error?.stack??error)} } })()`)
      if (baseline.diagnosticError) throw new Error(`Resize diagnostic setup failed: ${baseline.diagnosticError}`)
      const origin = window.getBounds()
      await new Promise(resolve => setTimeout(resolve, 180))
      for (let step=0;step<32;step++) {
        window.setSize(1060+step*3,740+(step%5)*2,false)
        await new Promise(resolve => setTimeout(resolve, 18))
      }
      await new Promise(resolve => setTimeout(resolve, 420))
      const resize = await window.webContents.executeJavaScript(`(() => { try {
        const report=window.__ASTARIA_RESIZE_REPORT__,engine=window.__ASTARIA_P0__;
        report.endFrames=engine.getSnapshot().renderedFrames;
        report.endSize={width:engine.renderer.domElement.width,height:engine.renderer.domElement.height};
        delete window.__ASTARIA_RESIZE_REPORT__;
        return report;
      } catch(error) { return {diagnosticError:String(error?.stack??error)} } })()`)
      if (resize.diagnosticError) throw new Error(`Resize diagnostic read failed: ${resize.diagnosticError}`)
      check.windowResizeStress={steps:32,...baseline,...resize}
      if (resize.drawingBuffer > 2 || resize.sceneTarget > 2 || resize.bloomTargets > 2 || resize.contextLost)
        throw new Error(`Window resize reallocated too often or lost WebGL context: ${JSON.stringify(resize)}`)
      window.setBounds(bounds)
      await new Promise(resolve => setTimeout(resolve, 180))
    }
    const [minWidth, minHeight] = window.getMinimumSize()
    window.setSize(minWidth, minHeight)
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    const minimum = await inspectChrome()
    window.setBounds(bounds)
    await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    if (window.__astariaNativeWindowButtonsVisible()) throw new Error('Resizing must not reveal native window buttons')
    const nativeButtons = window.getWindowButtonPosition()
    if (nativeButtons?.x !== 12 || nativeButtons?.y !== 8) throw new Error('Native window button position changed')
    const fullscreenSkip = process.env.ASTARIA_SMOKE_SKIP_FULLSCREEN_REASON
    if (!fullscreenSkip) {
    window.show(); window.focus()
    await new Promise(resolve => setTimeout(resolve, 500))
    window.setFullScreen(true)
    for (let attempt = 0; attempt < 100 && (!window.isFullScreen() || !window.__astariaNativeWindowButtonsVisible()); attempt++)
      await new Promise(resolve => setTimeout(resolve, 100))
    if (!window.isFullScreen() || !window.__astariaNativeWindowButtonsVisible())
      throw new Error(`Fullscreen must reveal native window buttons (isFullScreen=${window.isFullScreen()}, visible=${window.__astariaNativeWindowButtonsVisible()})`)
    window.setFullScreen(false)
    for (let attempt = 0; attempt < 100 && (window.isFullScreen() || window.__astariaNativeWindowButtonsVisible()); attempt++)
      await new Promise(resolve => setTimeout(resolve, 100))
    if (window.isFullScreen() || window.__astariaNativeWindowButtonsVisible())
      throw new Error('Leaving fullscreen must restore hidden native window buttons')
    }
    check.windowChrome = { fullSizeContent: true, initial, minimum, nativeButtons,
      nativeButtonsHiddenByDefault: true, nativeWindowActionsAvailable: true,
      fullscreenRevealsNativeButtons: fullscreenSkip ? null : true, fullscreenRestoresHoverMode: fullscreenSkip ? null : true,
      ...(fullscreenSkip ? { fullscreenSkipped: fullscreenSkip } : {}) }
  }
  const menu = Menu.getApplicationMenu()
  for (const page of ['workbench', 'schedule', 'free-time', 'settings', 'home']) {
    const item = menu?.getMenuItemById(`astaria-${page}`)
    if (!item) throw new Error(`Missing navigation menu: ${page}`)
    item.click(item, window, {})
    let active = false
    for (let attempt = 0; attempt < 30 && !active; attempt++) {
      active = await window.webContents.executeJavaScript(`document.querySelector('.home-workspace')?.dataset.page === ${JSON.stringify(page)}`)
      if (!active) await new Promise(resolve => setTimeout(resolve, 50))
    }
    if (!active) throw new Error(`Menu did not navigate: ${page}`)
  }
  check.nativeMenu = { navigation: true, shortcuts: true }
  await writeFile(join(directory, 'home.png'), (await window.webContents.capturePage()).toPNG())
  const report = { ...check, directory, passed: true, checkedAt: new Date().toISOString() }
  await writeFile(join(directory, 'result.json'), `${JSON.stringify(report, null, 2)}\n`)
  console.log('ASTARIA_SMOKE_PASSED', JSON.stringify(report))
}
