"""Browser smoke test for the one-step-at-a-time Telegram library (synthetic letter K, mocked APIs).

It reuses the fixtures and mocks of rhea-letter-rebuild-smoke.py and serves the same markup with the real RHEA
stylesheets and library-flow.mjs: only the active step is on screen, the next step opens when the panels reveal it,
the operator can go back to any step already reached, and the advanced tools open below any step.

Environment: the same as rhea-letter-rebuild-smoke.py (RHEA_SHOTS_DIR for screenshots, RHEA_BROWSER_PATH).
"""
import importlib.util
import shutil
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

sys.dont_write_bytecode = True  # the letter smoke is loaded as a module; keep tests/ free of caches

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('letter_smoke', here / 'rhea-letter-rebuild-smoke.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)

styles = here.parent / 'src' / 'rhea'
for name in ('tokens.css', 'styles.css', 'tones.css', 'ui.css'):
    shutil.copy(styles / name, smoke.site / name)
index = (smoke.site / 'index.html').read_text()
links = ''.join(f'<link rel="stylesheet" href="/{name}">' for name in ('tokens.css', 'styles.css', 'tones.css', 'ui.css'))
flow = index.replace('<link rel="stylesheet" href="/library.css">', links + '<link rel="stylesheet" href="/library.css">')
flow = flow.replace('<main class="library-main">', '<main class="library-main" id="conteudo">')
flow = flow.replace('</main>', '</main><script type="module" src="/library-flow.mjs"></script>')
flow = '<!doctype html><html lang="pt-BR" data-tone="floresta" data-theme="dark">' + flow.split('<!doctype html>', 1)[1]
(smoke.site / 'flow.html').write_text(flow)

steps = {n: f'.library-step[data-flow-step="{n}"]' for n in (1, 2, 3, 4)}


def only_step(page, active):
    for n, selector in steps.items():
        if n == active:
            expect(page.locator(selector)).to_be_visible()
        else:
            expect(page.locator(selector)).to_be_hidden()
    expect(page.locator(f'#library-flow [data-flow-go="{active}"]')).to_have_attribute('aria-current', 'step')


def scenario(playwright, viewport, mobile, label):
    smoke.fresh_state(execute=True)
    browser, page, errors = smoke.launch(playwright, viewport, mobile)
    page.goto(smoke.base + '/flow.html')
    page.locator('[data-rhea-telegram-library]').dispatch_event('rhea:telegram-show')
    nav = page.get_by_role('navigation', name='Etapas da reconstrução')
    expect(nav).to_be_visible()
    # Step 1: only the reader and MyAnimeList; steps 3 and 4 cannot be opened yet.
    only_step(page, 1)
    expect(page.locator('#library-tools')).to_be_hidden()
    expect(nav.locator('[data-flow-go="3"]')).to_be_disabled()
    expect(nav.locator('[data-flow-go="4"]')).to_be_disabled()
    smoke.snap(page, label + '-flow-1-history')
    page.get_by_role('button', name='Continuar para os tópicos').click()
    only_step(page, 2)
    expect(page.locator('#flow-title-2')).to_be_focused()
    # Step 2: Markdown, topics, Requests.
    page.locator('#forum-reference').click()
    expect(page.locator('#forum-reference-status')).to_contain_text('Referência de nomes em uso')
    expect(page.locator('#forum-organize')).to_be_visible()
    smoke.snap(page, label + '-flow-2-topics')
    page.locator('#forum-organize').click()
    # Step 3 opens by itself, with the focus on the letter plans.
    only_step(page, 3)
    expect(page.locator('#enrich-letter-options')).to_contain_text('Letra K')
    expect(page.locator('#enrich-letter-title')).to_be_focused()
    now = page.evaluate('Date.now()')
    page.clock.pause_at((now + 1_000) / 1000)
    smoke.snap(page, label + '-flow-3-letters')
    page.get_by_role('button', name='Organizar letra K').click()
    # Step 4: the rebuild, the MyAnimeList import and the write buttons.
    only_step(page, 4)
    expect(page.locator('#enrich-rebuild-title')).to_be_focused()
    smoke.import_done(page)
    expect(page.get_by_role('button', name='Autorizar escrita')).to_be_enabled()
    # The live stages agree with the panels, and the last one takes the reader to the writing.
    expect(page.locator('#enrich-stage-write')).to_have_attribute('data-state', 'ready')
    expect(page.locator('#enrich-op-state')).to_have_text('Pronta para autorizar')
    page.locator('[data-op-go="writing"]').click()
    expect(page.locator('#enrich-writing')).to_be_focused()
    page.locator('#enrich-rebuild-works > summary').click()
    page.locator('#enrich-work-query').fill('kanade')
    expect(page.locator('#enrich-rebuild-work-list > li:visible')).to_have_count(1)
    smoke.snap(page, label + '-flow-4-write')
    # Going back keeps the rebuild; going forward again returns to it.
    nav.locator('[data-flow-go="3"]').click()
    only_step(page, 3)
    expect(page.locator('#flow-title-3')).to_be_focused()
    nav.locator('[data-flow-go="4"]').click()
    only_step(page, 4)
    expect(page.get_by_role('button', name='Autorizar escrita')).to_be_enabled()
    # The advanced tools open below the current step and close again.
    tools = page.locator('#library-flow-tools')
    tools.click()
    expect(tools).to_have_attribute('aria-expanded', 'true')
    expect(page.locator('#library-tools')).to_be_visible()
    only_step(page, 4)
    tools.click()
    expect(page.locator('#library-tools')).to_be_hidden()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'horizontal overflow at ' + label
    assert smoke.copies() == [], 'nothing is written without the authorization'
    assert not errors, errors
    browser.close()


if __name__ == '__main__':
    with sync_playwright() as playwright:
        scenario(playwright, {'width': 390, 'height': 844}, True, 'mobile')
        scenario(playwright, {'width': 1280, 'height': 900}, False, 'desktop')
    print('Library flow smoke test passed.')
