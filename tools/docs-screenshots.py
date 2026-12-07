# Regenerates docs/*.png from the dev harness (English) and smoke-tests every UI language.
# Usage: pip install playwright && playwright install chromium && python tools/docs-screenshots.py
import asyncio, pathlib, sys
from playwright.async_api import async_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
BASE = (ROOT / 'src/ClaudeForVisualStudio/web/dev/dev.html').as_uri()
OUT = str(ROOT / 'docs') + '/'

async def approve(pg, n=1, timeout=25000):
    for _ in range(n):
        await pg.wait_for_selector('.perm .btn-primary', timeout=timeout)
        await pg.click('.perm .btn-primary')
        await pg.wait_for_timeout(150)

async def run(b, lang, shoot):
    errs = []
    def page(w=560, h=900):
        return b.new_page(viewport={'width': w, 'height': h}, device_scale_factor=2 if shoot else 1)
    def watch(pg, tag):
        pg.on('pageerror', lambda e: errs.append(f'{lang} {tag} {e}'))
        pg.on('console', lambda m: errs.append(f'{lang} {tag} {m.text}') if m.type == 'error' else None)
    def snap(pg, name):
        return pg.screenshot(path=OUT + name) if shoot else asyncio.sleep(0)
    q = f'lang={lang}'
    fix = 'Fix the order total calculation' if lang == 'en' else 'Corrige o cálculo do total'
    refs = 'Where is CalculateTotal used? I want the references' if lang == 'en' else 'Onde é usado o CalculateTotal? Quero as referências'
    plan = 'Make a plan for a price cache' if lang == 'en' else 'Faz um plano para cache de preços'

    pg = await page(); watch(pg, 'edit')
    await pg.goto(f'{BASE}?speed=3&{q}'); await pg.wait_for_timeout(300)
    await pg.fill('textarea.input', fix); await pg.keyboard.press('Enter')
    await pg.wait_for_selector('.perm .btn-primary', timeout=20000); await pg.wait_for_timeout(300)
    await snap(pg, 'approve-edit.png')
    await approve(pg, 2)
    await pg.wait_for_selector('.verify.vs-fail', timeout=30000); await pg.wait_for_timeout(400)
    await snap(pg, 'build-loop.png')

    pg = await page(); watch(pg, 'swarm')
    await pg.goto(f'{BASE}?speed=1&plan=1&{q}'); await pg.wait_for_timeout(300)
    await pg.click('.suggestion-agents'); await pg.wait_for_timeout(5000)
    await snap(pg, 'agents-in-chat.png')
    await pg.click('.view-switch .view-toggle:nth-child(2)'); await pg.wait_for_timeout(600)
    await snap(pg, 'agents-panel.png')
    await pg.click('.view-switch .view-toggle:nth-child(1)')
    await approve(pg, 1)
    await pg.wait_for_selector('.activity.merging:not([hidden])', timeout=40000); await pg.wait_for_timeout(2600)
    await snap(pg, 'combining-results.png')
    await pg.wait_for_selector('.turn-end', timeout=30000); await pg.wait_for_timeout(800)
    await pg.click('.meter'); await pg.wait_for_timeout(500)
    await snap(pg, 'usage.png')

    pg = await page(1000, 900); watch(pg, 'overview')
    await pg.goto(f'{BASE}?speed=2&plan=1&{q}'); await pg.wait_for_timeout(300)
    await pg.fill('textarea.input', fix); await pg.keyboard.press('Enter')
    await pg.wait_for_selector('.perm .btn-primary', timeout=20000)
    await pg.evaluate('() => CV.app.newSession()'); await pg.wait_for_timeout(400)
    await pg.click('.suggestion-agents:visible'); await pg.wait_for_timeout(2500)
    await pg.click('.view-switch .view-toggle:nth-child(3)'); await pg.wait_for_selector('.ov-need', timeout=8000); await pg.wait_for_timeout(600)
    await snap(pg, 'overview.png')
    body = await pg.inner_text('body')
    if 'undefined' in body: errs.append(f'{lang} overview: "undefined" in page text')

    pg = await page(); watch(pg, 'mcp')
    await pg.goto(f'{BASE}?speed=2&{q}'); await pg.wait_for_timeout(800)
    await pg.fill('textarea.input', refs); await pg.keyboard.press('Enter')
    await pg.wait_for_selector('.turn-end', timeout=20000)
    await pg.click('.tool-head >> text=' + ('References' if lang == 'en' else 'Referências')); await pg.wait_for_timeout(300)
    await snap(pg, 'vs-tools.png')

    pg = await page(); watch(pg, 'plan')
    await pg.goto(f'{BASE}?speed=3&{q}'); await pg.wait_for_timeout(300)
    await pg.fill('textarea.input', plan); await pg.keyboard.press('Enter')
    await pg.wait_for_selector('.perm', timeout=15000); await pg.wait_for_timeout(400)
    await snap(pg, 'plan-mode.png')

    pg = await page(); watch(pg, 'exc')
    await pg.goto(f'{BASE}?speed=1&exc=1&{q}')
    await pg.wait_for_selector('.exc', timeout=8000); await pg.wait_for_timeout(300)
    await snap(pg, 'debugger-exception.png')

    pg = await page(560, 980); watch(pg, 'git')
    await pg.goto(f'{BASE}?speed=2&{q}'); await pg.wait_for_timeout(400)
    await pg.click('.footer .icon-btn:last-child')
    await pg.wait_for_selector('.gitdlg .gitfile', timeout=8000); await pg.wait_for_timeout(1300)
    await snap(pg, 'commit-pr.png')
    await pg.select_option('.gitdlg select', 'main')
    await pg.click('.gitdlg-actions .btn-primary')
    await pg.wait_for_selector('.gitdone', timeout=10000)
    pg = await page(); watch(pg, 'context')
    await pg.goto(f'{BASE}?speed=2&ctx=problems&{q}')
    await pg.wait_for_selector('.cxdlg .cx-row', timeout=8000); await pg.wait_for_timeout(600)
    await snap(pg, 'context-panel.png')
    await pg.click('.cxdlg .cx-tab >> nth=1')
    await pg.wait_for_selector('.cxdlg .cx-row .cx-switch', timeout=8000)
    await pg.click('.cxdlg .cx-install'); await pg.click('.menu .menu-item >> nth=0'); await pg.wait_for_selector('.cx-layer .cx-radio', timeout=8000)
    await pg.click('.cx-layer .btn-primary'); await pg.wait_for_timeout(500)
    body = await pg.inner_text('body')
    if 'undefined' in body: errs.append(f'{lang} context: "undefined" in page text')

    # Any visible text that is a raw key or "undefined" means a missing translation.
    body = await pg.inner_text('body')
    if 'undefined' in body: errs.append(f'{lang} git: "undefined" in page text')
    return errs

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(args=['--no-sandbox'])
        errs = await run(b, 'en', True) + await run(b, 'pt-PT', False)
        await b.close()
    print('\n'.join(errs) or 'no errors')
    sys.exit(1 if errs else 0)

asyncio.run(main())
